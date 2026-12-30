// Review tab ("Member Portal.dc.html" and db.js): who sees it, and how its data is loaded and kept.
// Loads the portal's own script, so the rules tested are the ones the page runs.
const { test, mock, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

require("../review-stats.js"); // the page loads it as a script before its own code
const html = fs.readFileSync(path.join(__dirname, "..", "Member Portal.dc.html"), "utf8");
const start = html.indexOf(">", html.indexOf('<script type="text/x-dc"')) + 1;
const code = html.slice(start, html.indexOf("</script>", start));
class DCLogic { setState(p, cb) { this.state = { ...this.state, ...p }; if (cb) cb(); } }
const Component = new Function("DCLogic", code + "\nreturn Component;")(DCLogic);

// a browser's localStorage, for local mode
const store = {};
const fakeStorage = { getItem: k => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); } };

// Tuesday 29 Dec 2026, 12:00 IST
let realStorage;
beforeEach(() => {
  mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-29T06:30:00Z") });
  realStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { value: fakeStorage, configurable: true });
  for (const k of Object.keys(store)) delete store[k];
});
afterEach(() => {
  mock.timers.reset();
  if (realStorage) Object.defineProperty(globalThis, "localStorage", realStorage); else delete globalThis.localStorage;
});

const K = (monday, day, slot) => `w${monday}|${day}|${slot}`;
const rec = (song, by, extra) => ({ song, songId: null, by, with: [], goal: "full run", outcome: null, leftover: null, ...extra });
const portal = (user, more = {}) => { const c = new Component(); c.state = { ...c.state, user, ...more }; return c; };

test("Review tab: only reviewers see it; day managers and members don't", () => {
  const sees = c => { c.state.tab = "review"; const v = c.renderVals(); return [v.canReview, v.onReview]; };
  assert.deepEqual(sees(portal("Niyati", { server: true, reviewer: "Niyati" })), [true, true]);
  assert.deepEqual(sees(portal("Alice", { server: true })), [false, false], "a member");
  assert.deepEqual(sees(portal("Saumitra", { server: true })), [false, false], "a day manager");
  assert.deepEqual(sees(portal("Alice", { server: true, reviewer: "Niyati" })), [false, false], "someone else signed in on the same browser");
  assert.deepEqual(sees(portal("Chivukula Vydik", { server: true })), [false, false], "the database decides, not the page");
  assert.deepEqual(sees(portal("Chivukula Vydik")), [true, true], "local mode: the tracker admin");
  assert.deepEqual(sees(portal("Alice")), [false, false], "local mode: a member");
});

test("reviewers see every song on Progress but can't mark, undo or message on days they don't manage", () => {
  const a = K(20261221, "Monday", "6-7"), b = K(20261221, "Tuesday", "6-7");
  const c = portal("Niyati", { server: true, reviewer: "Niyati", bookings: { [a]: rec("Tum Hi Ho", "Bob"), [b]: rec("Tum Hi Ho", "Bob") }, noShows: { [a]: "Saumitra" } });
  assert.equal(c.isTracker(), true);
  c.setState({ progOpen: c.songIdent(rec("Tum Hi Ho")).key });
  const v = c.renderVals();
  assert.equal(v.progTracker, true);
  assert.equal(v.progSongs[0].slots.length, 2);
  assert.ok(v.progSongs[0].slots.every(x => !x.canMark && !x.canUndo));
  assert.equal(v.flags[0].slots[0].canMessage, false);
  assert.equal(c.managesDay("Monday"), false);
});

test("review notes never stay on the device in server mode, and go when you sign out", () => {
  const reviews = [{ id: 1, kind: "checkin", member: "Alice", note: "private" }];
  const c = portal("Niyati", { server: true, reviewer: "Niyati", reviews, tab: "review" });
  c.persist({ dismissedNotifs: [] });
  assert.ok(!JSON.stringify(store).includes("private"));
  c.renderVals().signOut();
  assert.deepEqual([c.state.reviews, c.state.reviewer, c.state.tab], [[], null, "mine"]);

  const local = portal("Chivukula Vydik", { reviews });
  local.persist({ dismissedNotifs: [] });
  assert.ok(JSON.stringify(store).includes("private"), "local mode has nowhere else to keep them");
});

test("a failed load of no-show marks is shown on the page to trackers, and only to them", async () => {
  const db = { serverMode: true, loadNoShows: async () => { throw new Error("permission denied"); } };
  const niyati = portal("Niyati", { server: true, reviewer: "Niyati" }); niyati.db = db;
  await niyati.pullNoShows();
  let v = niyati.renderVals();
  assert.match(v.statsErr, /No-show marks.*permission denied/);
  assert.equal(v.progErr, true);
  for (const name of ["statsErr", "progErr"]) assert.ok(html.slice(0, start).includes(`value="{{ ${name} }}"`), name + " has a place on the page");
  niyati.db = { serverMode: true, loadNoShows: async () => ({}) };
  await niyati.pullNoShows();
  v = niyati.renderVals();
  assert.deepEqual([v.statsErr, v.progErr], ["", false], "gone once they load");
  const alice = portal("Alice", { server: true }); alice.db = db;
  await alice.pullNoShows();
  assert.equal(alice.renderVals().progErr, false);
});

test("allRows loads page after page, in order, until none are left", async () => {
  const { allRows } = await import("../db.js");
  const table = Array.from({ length: 2300 }, (_, i) => i), asked = [];
  // the server hands back 1,000 at most, whatever is asked for
  const page = async from => { asked.push(from); return { data: table.slice(from, from + 1000), error: null }; };
  assert.deepEqual(await allRows(page), table);
  assert.deepEqual(asked, [0, 1000, 2000, 2300]);
  assert.deepEqual(await allRows(async () => ({ data: [], error: null })), []);
  await assert.rejects(allRows(async from => from ? { data: null, error: new Error("lost connection") } : { data: [1], error: null }), /lost connection/, "never half the rows");
});

test("local mode: reviews are saved, loaded newest first and undone", async () => {
  const db = await import("../db.js");
  assert.deepEqual(await db.loadReviews(), []);
  const first = await db.addReview({ kind: "wrap", member: "Alice", slot_keys: ["w20261221|Monday|6-7"], note: "  spoke to them  " }, "Chivukula Vydik");
  const second = await db.addReview({ kind: "stuck", song_key: "kunfayakun", slot_keys: [], note: "x".repeat(600) }, "Chivukula Vydik");
  assert.equal(first.note, "spoke to them");
  assert.equal(second.note.length, 500);
  assert.deepEqual((await db.loadReviews()).map(r => r.id), [second.id, first.id]);
  await db.undoReview(second.id);
  assert.deepEqual((await db.loadReviews()).map(r => r.kind), ["wrap"]);
});

/* ---------- Overview and Flags ---------- */
const STATS = globalThis.MC_STATS;
const data = (bookings, noShows = {}, songs = []) => ({ bookings, noShows, songs });
const done = { outcome: "done" }, partly = { outcome: "partly", leftover: "bridge" };

test("overview: 7 days against the 7 before; holds and no-shows left out, practice counts for members only", () => {
  const gone = K(20261221, "Friday", "6-7");
  const o = STATS.overview(data({
    [K(20261228, "Tuesday", "9-10")]: rec("Tum Hi Ho", "Alice", { with: ["Bob", "Alice"], ...done }), // today, already over
    [K(20261228, "Tuesday", "6-7")]: rec("Tum Hi Ho", "Zed"),                            // later today: not yet
    [K(20261221, "Wednesday", "6-7")]: rec("tum hi ho!", "Carol", partly),                // the first of the 7 days
    [K(20261228, "Monday", "7-8")]: rec("practice session", "Dave", { goal: null }),
    [K(20261228, "Monday", "8-9")]: rec("Event setup", "Erin", { hold: true }),
    [gone]: rec("Pehla Nasha", "Frank", done),
    [K(20261221, "Saturday", "6-7")]: rec("Old Song", "Alice", { goal: null }),           // booked before goals
    [K(20261221, "Tuesday", "6-7")]: rec("Pehla Nasha", "Bob"),                           // the week before
    [K(20261214, "Wednesday", "6-7")]: rec("Pehla Nasha", "Bob", done),                   // the first of the 7 before
    [K(20261214, "Tuesday", "6-7")]: rec("Too Old", "Gina", done),
  }, { [gone]: "Divya" }));
  assert.deepEqual(o.now, { songSlots: 3, practice: 1, songs: 2, members: 4, closed: 2, done: 1, noGoal: 1 });
  assert.deepEqual(o.before, { songSlots: 2, practice: 0, songs: 1, members: 1, closed: 1, done: 1, noGoal: 0 });
  assert.deepEqual(o.days.map(d => [d.day, d.now, d.before]), [["2026-12-23", 1, 1], ["2026-12-24", 0, 0], ["2026-12-25", 0, 0],
    ["2026-12-26", 1, 0], ["2026-12-27", 0, 0], ["2026-12-28", 0, 0], ["2026-12-29", 1, 1]]);
});

test("a slot belongs to the India day it starts on: 11 PM stays, 12 AM is the next day", () => {
  const days = STATS.counted(data({ [K(20261221, "Monday", "11-12*")]: rec("A", "Alice"), [K(20261221, "Monday", "12-1*")]: rec("A", "Alice") }), 0, Date.now()).map(x => x.day);
  assert.deepEqual(days, ["2026-12-22", "2026-12-21"]);
});

test("current songs: stuck first and over no recent slots, 14 and 28 day limits, next slot", () => {
  const next = K(20261228, "Wednesday", "6-7");
  const rows = STATS.songRows(data({
    [K(20261221, "Monday", "6-7")]: rec("Active", "Alice", done),
    [K(20261228, "Friday", "6-7")]: rec("Active", "Bob"),
    [next]: rec("Active", "Bob"),
    [K(20261228, "Wednesday", "7-8")]: rec("Quiet", "Bob", { hold: true }),
    [K(20261214, "Tuesday", "9-10")]: rec("Quiet", "Alice", done),                        // ended 14 days and 2 hours ago
    [K(20261214, "Tuesday", "6-7")]: rec("Just in time", "Alice", done),                  // 13 days and 17 hours ago
    [K(20261207, "Monday", "6-7")]: rec("Zzz Stuck", "Alice", partly),
    [K(20261207, "Tuesday", "6-7")]: rec("Zzz Stuck", "Alice", partly),
    [K(20261207, "Wednesday", "6-7")]: rec("Zzz Stuck", "Alice", partly),
    [K(20261130, "Monday", "6-7")]: rec("Forgotten", "Alice", done),                      // more than 28 days ago
    [K(20261221, "Tuesday", "6-7")]: rec("practice session", "Alice", { goal: null }),
  }));
  assert.deepEqual(rows.map(r => [r.name, r.status, r.next]), [["Zzz Stuck", "stuck", null], ["Active", "ok", next], ["Just in time", "ok", null], ["Quiet", "quiet", null]]);
});

test("Overview on the page: goals as 'x of y', bookings without a goal explained, sections switch", () => {
  const c = portal("Niyati", { server: true, reviewer: "Niyati", tab: "review", bookings: {
    [K(20261221, "Saturday", "6-7")]: rec("Tum Hi Ho", "Alice", { goal: null }), [K(20261221, "Friday", "6-7")]: rec("Pehla Nasha", "Bob", done) } });
  let v = c.renderVals();
  assert.deepEqual(v.revTiles.map(t => t.value), ["2", "2", "2", "1 of 1"]);
  assert.equal(v.revTiles[3].before, "7 days before: none wrapped up");
  assert.match(v.revNoGoal, /^1 song slot .*weren't tracked/);
  assert.deepEqual(v.revSongs.map(s => [s.name, s.result]), [["Pehla Nasha", "Done"], ["Tum Hi Ho", "not tracked"]]);
  v.revTabs[1].onClick();
  v = c.renderVals();
  assert.deepEqual([v.onRevOverview, v.onRevFlags, v.noRevFlags], [false, true, true]);
  const none = portal("Niyati", { server: true, reviewer: "Niyati", tab: "review" }).renderVals();
  assert.deepEqual([none.noRevSongs, none.revTiles[0].value, none.revNoGoal], [true, "0", ""], "nothing booked");
  assert.deepEqual(portal("Alice", { server: true, tab: "review", bookings: c.state.bookings }).renderVals().revSongs, [], "a member gets nothing");
});

// a db that saves like the real one, enough for reviews
const fakeDb = () => { let id = 0; const calls = []; return { calls, serverMode: true,
  addReview: async (r, reviewer) => { calls.push(r); return { id: ++id, member: null, song_key: null, ...r, reviewer, created_at: "2026-12-29T06:30:00Z" }; }, undoReview: async () => {} }; };

test("Mark reviewed hides the flag; a new slot, another kind or another person's review doesn't; undo brings it back", async () => {
  const a = K(20261221, "Monday", "6-7"), b = K(20261221, "Tuesday", "6-7"), n = K(20261221, "Wednesday", "6-7");
  const c = portal("Niyati", { server: true, reviewer: "Niyati", tab: "review", revTab: "flags", bookings: { [a]: rec("Tum Hi Ho", "Bob"), [b]: rec("Tum Hi Ho", "Bob") } });
  c.db = fakeDb();
  let v = c.renderVals();
  assert.deepEqual(v.revFlags.map(f => [f.title, f.slots.length]), [["Bob", 2]]);
  v.revFlags[0].onNote({ target: { value: "spoke to them" } });
  await c.renderVals().revFlags[0].onReviewed();
  assert.deepEqual(c.db.calls, [{ kind: "wrap", member: "Bob", slot_keys: [b, a], note: "spoke to them" }]);
  v = c.renderVals();
  assert.deepEqual([v.revFlags.length, v.revDone[0].note, v.revDone[0].by, v.revDone[0].canUndo], [0, "spoke to them", "reviewed by Niyati · 29 Dec", true]);
  assert.equal(v.flags.length, 1, "Progress still shows it to day managers");

  const saved = c.state.reviews[0];
  for (const other of [{ kind: "noshow" }, { member: "Alice" }, { slot_keys: [a] }]) {
    c.setState({ reviews: [{ ...saved, ...other }] });
    assert.equal(c.renderVals().revFlags.length, 1, JSON.stringify(other));
  }
  c.setState({ reviews: [{ ...saved, reviewer: "Jaeden" }] });
  assert.deepEqual([c.renderVals().revFlags.length, c.renderVals().revDone[0].canUndo], [0, false], "hidden for every GenSec, undone only by its own");

  c.setState({ reviews: [saved], bookings: { ...c.state.bookings, [n]: rec("Tum Hi Ho", "Bob") } });
  v = c.renderVals();
  assert.deepEqual([v.revFlags[0].slots.length, v.revDone.length], [3, 0], "a new slot brings it back");
  delete c.state.bookings[n];
  await c.renderVals().revDone[0].onUndo();
  assert.deepEqual([c.renderVals().revFlags.length, c.state.reviews], [1, []]);
});

test("a stuck song is reviewed as a song, and a failed save keeps the flag and the note", async () => {
  const s = ["Monday", "Tuesday", "Wednesday"].map(d => K(20261221, d, "6-7"));
  const c = portal("Niyati", { server: true, reviewer: "Niyati", tab: "review", revTab: "flags", songs: [{ id: 7, name: "Kun Faya Kun" }],
    bookings: Object.fromEntries(s.map(k => [k, rec("kun faya kun!", "Bob", partly)])) });
  c.db = { ...fakeDb(), addReview: async () => { throw new Error("no connection"); } };
  c.renderVals().revFlags[0].onNote({ target: { value: "keep me" } });
  await c.renderVals().revFlags[0].onReviewed();
  const f = c.renderVals().revFlags[0];
  assert.deepEqual([f.note, f.err, f.saveLabel], ["keep me", "Not saved. no connection", "Mark reviewed"]);
  c.db = fakeDb();
  await f.onReviewed();
  assert.deepEqual(c.db.calls.map(r => [r.kind, r.song_key, r.member]), [["stuck", "id:7", undefined]]);
  assert.equal(c.renderVals().revFlags.length, 0);
});
