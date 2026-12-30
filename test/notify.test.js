// Security tests for the email endpoints, with Supabase and SMTP faked out.
const { test, describe, beforeEach, mock } = require("node:test");
const assert = require("node:assert/strict");

process.env.SUPABASE_URL = "https://fake.supabase.test";
process.env.SUPABASE_SERVICE_ROLE_KEY = "x";
process.env.SMTP_USER = "club@example.test";
process.env.SMTP_PASS = "x";
delete process.env.VAPID_PUBLIC_KEY;
process.env.CHAT_KEY = require("node:crypto").randomBytes(32).toString("base64");

// fakes must be installed before the handlers load (they destructure at require time)
const MEMBERS = [
  { name: "Alice", email: "alice@student.nitw.ac.in" },
  { name: "Bob", email: "bob@student.nitw.ac.in" },
];
let tables, sent, log; // log: pushes and row updates, in the order they happened
function query(rows) {
  const q = { then: (ok, err) => Promise.resolve({ data: rows, error: null }).then(ok, err) };
  for (const m of ["select", "gte", "lt", "in", "match", "delete", "order"]) q[m] = () => q;
  q.update = patch => ({ ...q, match: where => { log.push({ update: patch, where }); return q; }, eq: (col, v) => { log.push({ update: patch, where: { [col]: v } }); return q; } });
  q.eq = (col, v) => query(rows.filter(r => !(col in r) || r[col] === v)); // filters on columns the fake rows have
  q.ilike = (col, v) => query(rows.filter(r => String(r[col]).toLowerCase() === String(v).toLowerCase()));
  q.range = (a, b) => query(rows.slice(a, b + 1));
  q.maybeSingle = async () => ({ data: rows[0] || null });
  return q;
}
require("@supabase/supabase-js").createClient = () => ({
  auth: { getUser: async t => ({ data: { user: { good: { email: "alice@student.nitw.ac.in" }, outsider: { email: "eve@gmail.com" } }[t] || null } }) },
  from: name => query(tables[name] || []),
  rpc: () => query([]),
});
require("nodemailer").createTransport = () => ({ sendMail: async m => { sent.push(m); } });
// pushes are logged, not sent; 0 = "nobody's phone got it", same as running without VAPID keys
require("../api/_push").pushTo = async (sb, names, payload) => { log.push({ push: payload, names }); return 0; };

const notifyNewEvent = require("../api/notify-new-event");
const notifyEvents = require("../api/notify-events");
const bandCall = require("../api/band-call");
const bandChat = require("../api/band-chat");

async function call(handler, { method = "POST", body = {}, headers = {} } = {}) {
  const res = {
    statusCode: 200, headers: {}, body: undefined,
    setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
    end() { return this; },
  };
  await handler({ method, body, headers }, res);
  return res;
}

const XSS = '<img src=x onerror="alert(1)">';
beforeEach(() => { tables = { members: MEMBERS }; sent = []; log = []; });

describe("notify-new-event", () => {
  const ev = { title: XSS, description: "<script>steal()</script>", event_date: "2026-12-10", event_time: "18:00", all_members: true };

  test("401 without a token", async () => {
    assert.equal((await call(notifyNewEvent, { body: ev })).statusCode, 401);
    assert.equal(sent.length, 0);
  });

  test("401 with an invalid token", async () => {
    assert.equal((await call(notifyNewEvent, { body: ev, headers: { authorization: "Bearer forged" } })).statusCode, 401);
    assert.equal(sent.length, 0);
  });

  test("403 for a signed-in user who isn't on the roster", async () => {
    assert.equal((await call(notifyNewEvent, { body: ev, headers: { authorization: "Bearer outsider" } })).statusCode, 403);
    assert.equal(sent.length, 0);
  });

  test("member-written text is escaped in the email HTML", async () => {
    const r = await call(notifyNewEvent, { body: ev, headers: { authorization: "Bearer good" } });
    assert.equal(r.statusCode, 200);
    const { html } = sent[0];
    assert.ok(!html.includes("<img src=x"), "title not escaped");
    assert.ok(!html.includes("<script>steal"), "description not escaped");
    assert.ok(html.includes("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;"));
  });

  test("only roster emails receive it — outside addresses are dropped", async () => {
    const body = { ...ev, all_members: false, participants: ["BOB@student.nitw.ac.in", "victim@gmail.com"] };
    await call(notifyNewEvent, { body, headers: { authorization: "Bearer good" } });
    assert.deepEqual(sent[0].bcc, ["bob@student.nitw.ac.in"]);
  });

  test("nobody valid to send to → nothing sent", async () => {
    const body = { ...ev, all_members: false, participants: ["victim@gmail.com"] };
    const r = await call(notifyNewEvent, { body, headers: { authorization: "Bearer good" } });
    assert.deepEqual(r.body, { sent: 0 });
    assert.equal(sent.length, 0);
  });

  test("the lead is the signed-in caller, not whatever the body claims", async () => {
    await call(notifyNewEvent, { body: { ...ev, created_by: "bob@student.nitw.ac.in" }, headers: { authorization: "Bearer good" } });
    assert.match(sent[0].text, /Lead: Alice/);
  });

  test("rejects malformed dates and oversized text", async () => {
    const h = { authorization: "Bearer good" };
    assert.equal((await call(notifyNewEvent, { body: { ...ev, event_date: "tomorrow" }, headers: h })).statusCode, 400);
    assert.equal((await call(notifyNewEvent, { body: { ...ev, title: "x".repeat(201) }, headers: h })).statusCode, 400);
    assert.equal(sent.length, 0);
  });

  test("unknown event_type (e.g. __proto__) falls back to the default colours", async () => {
    const r = await call(notifyNewEvent, { body: { ...ev, event_type: "__proto__" }, headers: { authorization: "Bearer good" } });
    assert.equal(r.statusCode, 200);
    assert.match(sent[0].subject, /New Event/);
  });
});

describe("notify-events (reminder cron)", () => {
  test("event text stored by members is escaped in reminder emails", async () => {
    const soon = new Date(Date.now() + 10 * 60000 + 330 * 60000); // 10 min from now, in IST wall-clock
    tables.events = [{
      id: 1, title: XSS, description: "<script>x()</script>", all_members: true, event_type: "__proto__",
      event_date: soon.toISOString().slice(0, 10), event_time: soon.toISOString().slice(11, 16),
      notified_1d: true, notified_15m: false,
    }];
    const r = await call(notifyEvents, { method: "GET" });
    assert.equal(r.body.sent, 1);
    assert.ok(!sent[0].html.includes("<img src=x"));
    assert.ok(!sent[0].html.includes("<script>x"));
  });
});

describe("notify-events: slot goals", () => {
  // Monday 28 Dec 2026, 5:30 PM IST. Slots that day: "6-7" starts in 30 min, "4-5" ended 30 min ago
  const at = fn => async () => {
    mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-28T12:00:00Z") });
    try { await fn(); } finally { mock.timers.reset(); }
  };
  const slot = (s, extra) => ({ week: 20261228, day: "Monday", slot: s, song: "Tum Hi Ho", booked_by: "Alice", players: ["Bob"],
    hold: false, notified: true, goal: "full run at tempo", outcome: null, wrap_notified: false, ...extra });

  test("the goal is in the 1-hour reminder, escaped in the HTML", at(async () => {
    tables.bookings = [slot("6-7", { notified: false, goal: XSS })];
    const r = await call(notifyEvents, { method: "GET" });
    assert.equal(r.body.slotsSent, 1);
    assert.ok(!sent[0].html.includes("<img src=x"), "goal not escaped");
    assert.ok(sent[0].html.includes("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;"));
    assert.match(sent[0].text, /Goal: <img/, "plain-text part carries the goal");
    assert.match(log.find(x => x.push).push.body, /goal: /);
  }));

  test("asks how it went only for ended, unclosed slots with a goal, within 3 hours", at(async () => {
    tables.bookings = [
      slot("4-5"),                            // ended 30 min ago: ask
      slot("5-6"),                            // still running
      slot("3-4", { hold: true }),            // a manager's hold
      slot("2-3", { goal: null }),            // booked before goals existed
      slot("1-2", { outcome: "partly" }),     // already wrapped up
      slot("12-1"),                           // ended 4.5 hours ago
      slot("11-12", { wrap_notified: true }), // already asked
    ];
    const r = await call(notifyEvents, { method: "GET" });
    assert.equal(r.body.wrapsSent, 1);
    const pushes = log.filter(x => x.push && x.push.tag.startsWith("wrap-"));
    assert.deepEqual(pushes.map(x => x.push.tag), ["wrap-20261228-Monday-4-5"]);
    assert.equal(pushes[0].push.title, "How did the slot go?");
    assert.equal(pushes[0].push.body, "Tum Hi Ho · goal: full run at tempo");
    assert.deepEqual(pushes[0].names, ["Alice", "Bob"]);
    assert.equal(sent.length, 0, "push only, no email");
    // the flag goes on after the push, so a crash in between asks again rather than never
    const flag = log.findIndex(x => x.update && x.update.wrap_notified);
    assert.ok(flag > log.indexOf(pushes[0]), "flag set after sending");
    assert.deepEqual(log[flag].where, { week: 20261228, day: "Monday", slot: "4-5" });
    assert.equal(log.filter(x => x.update && x.update.wrap_notified).length, 1);
  }));
});

describe("band-call (ring the band)", () => {
  const ring = (token, band = 1) => call(bandCall, { body: { band }, headers: token ? { authorization: "Bearer " + token } : {} });

  test("401 without a token, 403 for someone off the roster", async () => {
    tables.bands = [{ id: 1, song_id: 5, members: ["Alice", "Bob"] }];
    assert.equal((await ring(null)).statusCode, 401);
    assert.equal((await ring("outsider")).statusCode, 403);
  });

  test("a club member outside the band can't ring it", async () => {
    tables.bands = [{ id: 1, song_id: 5, members: ["Bob", "Carol"] }];
    assert.equal((await ring("good")).statusCode, 403);
  });

  test("a band member can ring their band", async () => {
    tables.bands = [{ id: 1, song_id: 5, members: ["Alice", "Bob"] }];
    tables.songs = [{ id: 5, name: "Tum Hi Ho" }];
    const r = await ring("good");
    assert.equal(r.statusCode, 200);
  });

  test("missed call: only a band member can send it, and it doesn't ring again", async () => {
    const missed = () => call(bandCall, { body: { band: 1, missed: true }, headers: { authorization: "Bearer good" } });
    tables.bands = [{ id: 1, song_id: 5, members: ["Bob", "Carol"] }];
    assert.equal((await missed()).statusCode, 403);
    tables.bands = [{ id: 1, song_id: 5, members: ["Alice", "Bob"] }];
    const r = await missed();
    assert.equal(r.statusCode, 200);
    assert.ok(!("rung" in r.body), "a missed call isn't a new ring");
  });

  test("one-to-one: only a bandmate other than yourself can be called", async () => {
    const one = to => call(bandCall, { body: { band: 1, to, missed: true }, headers: { authorization: "Bearer good" } });
    tables.bands = [{ id: 1, song_id: 5, members: ["Alice", "Bob", "Carol"] }];
    assert.equal((await one("Bob")).statusCode, 200);
    assert.equal((await one("Alice")).statusCode, 400, "not yourself");
    assert.equal((await one("Dave")).statusCode, 400, "not someone outside the band");
  });
});

describe("band-chat deletes", () => {
  const post = body => call(bandChat, { body: { band: 1, ...body }, headers: { authorization: "Bearer good" } });

  test("you can delete your own message, not someone else's", async () => {
    tables.bands = [{ id: 1, members: ["Alice", "Bob"] }];
    tables.band_messages = [{ id: 7, band_id: 1, author: "Alice" }, { id: 8, band_id: 1, author: "Bob" }];
    assert.equal((await post({ remove: 7 })).statusCode, 200);
    assert.equal((await post({ remove: 8 })).statusCode, 403);
  });

  test("only a band member can delete the chat", async () => {
    tables.bands = [{ id: 1, members: ["Bob", "Carol"] }];
    assert.equal((await post({ removeChat: true })).statusCode, 403);
    tables.bands = [{ id: 1, members: ["Alice", "Bob"] }];
    assert.equal((await post({ removeChat: true })).statusCode, 200);
  });
});

test("a call stops ringing when someone else joins or the caller hangs up", () => {
  const { callSettled } = bandCall;
  assert.ok(callSettled({ kind: "join", from: "Bob" }, "Alice"));
  assert.ok(callSettled({ kind: "leave", from: "Alice" }, "Alice"));
  assert.ok(!callSettled({ kind: "join", from: "Alice" }, "Alice"), "the caller's own join");
  assert.ok(!callSettled({ kind: "leave", from: "Bob" }, "Alice"), "someone else leaving");
  assert.ok(!callSettled({ kind: "ring", from: "Alice" }, "Alice"));
  assert.ok(!callSettled(null, "Alice"));
  const room = bandCall.pairRoom("Bob", "Alice");
  assert.equal(room, bandCall.pairRoom("Alice", "Bob"), "both sides get the same room");
  assert.ok(callSettled({ kind: "join", from: "Bob", room }, "Alice", room));
  assert.ok(!callSettled({ kind: "join", from: "Carol" }, "Alice", room), "a band call on the same channel doesn't settle a one-to-one call");
});

describe("band chat tags", () => {
  const { taggedIn } = bandCall;
  const now = () => new Date().toISOString();
  const tag = (token, message = 7) => call(bandCall, { body: { band: 1, message }, headers: { authorization: "Bearer " + token } });

  test("each @ takes the longest name; names that aren't in the band don't count", () => {
    const band = ["Abhinav", "Abhinav S N", "Bob"];
    assert.deepEqual(taggedIn("hey @Abhinav S N and @Bob, also @Mallory", band).sort(), ["Abhinav S N", "Bob"]);
    assert.deepEqual(taggedIn("@Abhinav are you in?", band), ["Abhinav"]);
    assert.deepEqual(taggedIn("mail me at a@Bob.com", band), [], "an email address isn't a tag");
  });

  test("you can only send tag alerts for your own, fresh message in that band", async () => {
    tables.bands = [{ id: 1, song_id: 5, members: ["Alice", "Bob"] }];
    tables.band_messages = [{ id: 7, band_id: 1, author: "Bob", body: "@Alice hi", created_at: now() }];
    assert.equal((await tag("good")).statusCode, 403, "someone else's message");
    tables.band_messages = [{ id: 7, band_id: 1, author: "Alice", body: "@Bob hi", created_at: new Date(Date.now() - 3600e3).toISOString() }];
    assert.equal((await tag("good")).statusCode, 403, "old message replayed");
    tables.band_messages = [{ id: 7, band_id: 2, author: "Alice", body: "@Bob hi", created_at: now() }];
    assert.equal((await tag("good")).statusCode, 403, "message from another band");
  });

  test("tags the people named in the saved message, never yourself", async () => {
    tables.bands = [{ id: 1, song_id: 5, members: ["Alice", "Bob"] }];
    tables.band_messages = [{ id: 7, band_id: 1, author: "Alice", body: "@Bob @Alice capo on 3?", created_at: now() }];
    const r = await tag("good");
    assert.equal(r.statusCode, 200);
    assert.deepEqual(r.body.tagged, ["Bob"]);
  });

  test("encrypted message: tags come from the sender, but only bandmates, never yourself", async () => {
    tables.bands = [{ id: 1, song_id: 5, members: ["Alice", "Bob"] }];
    tables.band_messages = [{ id: 7, band_id: 1, author: "Alice", body: "e1:abc:def", created_at: now() }];
    const r = await call(bandCall, { body: { band: 1, message: 7, tagged: ["Bob", "Alice", "Mallory", "Bob"] }, headers: { authorization: "Bearer good" } });
    assert.equal(r.statusCode, 200);
    assert.deepEqual(r.body.tagged, ["Bob"]);
  });
});

describe("band chat encryption (db.js)", () => {
  test("chat key sealed for a device opens only with that device's key; messages round-trip", async () => {
    const db = await import("../db.js");
    const { subtle } = globalThis.crypto;
    const EC = { name: "ECDH", namedCurve: "P-256" };
    const alice = await subtle.generateKey(EC, false, ["deriveBits"]);
    const bob = await subtle.generateKey(EC, false, ["deriveBits"]);
    const raw = crypto.getRandomValues(new Uint8Array(32));

    const sealed = await db.seal(await subtle.exportKey("jwk", alice.publicKey), raw);
    assert.deepEqual(await db.unseal(alice.privateKey, sealed), raw);
    await assert.rejects(db.unseal(bob.privateKey, sealed), "another device can't open it");

    const body = await db.encryptText(raw, "capo on 3? 🎸 @Bob");
    assert.ok(body.startsWith("e1:") && !body.includes("capo"));
    assert.equal(await db.decryptText(raw, body), "capo on 3? 🎸 @Bob");
    await assert.rejects(db.decryptText(crypto.getRandomValues(new Uint8Array(32)), body), "wrong key");
    const [iv, ct] = body.slice(3).split(":");
    const flipped = "e1:" + iv + ":" + (ct[0] === "A" ? "B" : "A") + ct.slice(1);
    await assert.rejects(db.decryptText(raw, flipped), "tampered message");
  });
});

describe("monthly report email", () => {
  const todaysSlots = require("../api/todays-slots");
  const STATS = require("../review-stats.js");
  const b = (day, song, extra) => ({ week: 20261207, day, slot: "6-7", song, song_id: null, booked_by: "Alice", players: ["Bob"], hold: false, goal: "run", outcome: "done", leftover: null, ...extra });
  const run = async iso => {
    process.env.CRON_SECRET = "s";
    mock.timers.enable({ apis: ["Date"], now: new Date(iso) });
    try { return await call(todaysSlots, { method: "GET", headers: { authorization: "Bearer s" } }); }
    finally { mock.timers.reset(); delete process.env.CRON_SECRET; }
  };
  const reports = () => sent.filter(m => /report/.test(m.subject));
  beforeEach(() => { Object.assign(tables, { reviewers: [{ name: "Bob" }], songs: [], no_shows: [{ week: 20261207, day: "Friday", slot: "6-7", marked_by: "Alice" }],
    bookings: [b("Monday", "Tilak"), b("Tuesday", "Tilak", { outcome: "partly" }), b("Wednesday", "practice", { goal: null, outcome: null }), b("Friday", "Tilak"), b("Saturday", "Setup", { hold: true })] }); });

  test("goes to reviewers on the 1st, India time, with last month's counts, a link and no names", async () => {
    const r = await run("2027-01-01T01:30:00Z"); // 7 AM IST
    assert.equal(r.body.reports, 1);
    const [m] = reports();
    assert.deepEqual([reports().length, m.to, m.subject], [1, "bob@student.nitw.ac.in", "Music Club report: December 2026"]);
    assert.match(m.text, /Slots booked: 3 \(November 2026: 0\)/);
    assert.match(m.text, /Goals done: 1 of 2/);
    assert.match(m.text, /No-shows: 1/);
    assert.match(m.text, /\/portal\?review=2026-12/);
    for (const name of ["Alice", "Bob", "Tilak"]) assert.ok(!(m.text + m.html).includes(name), name);
    assert.equal(sent.length, 3, "and the digest still reaches both members");
  });

  test("not on any other day", async () => {
    assert.equal((await run("2026-12-31T01:30:00Z")).body.reports, 0);
    assert.equal(reports().length, 0);
  });

  test("a failure sends no report but never stops the digest", async () => {
    const real = STATS.monthReport, quiet = mock.method(console, "error", () => {});
    STATS.monthReport = () => { throw new Error("broken"); };
    try { assert.equal((await run("2027-01-01T01:30:00Z")).body.reports, 0); } finally { STATS.monthReport = real; quiet.mock.restore(); }
    assert.deepEqual([reports().length, sent.length], [0, 2]);
  });
});
