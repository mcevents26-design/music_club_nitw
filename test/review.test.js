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

/* ---------- monthly report ---------- */
const at = iso => Date.parse(iso);

test("month edges are India time: 11 PM on the 31st is this month, 12 AM is the next", () => {
  const d = data({
    [K(20261228, "Thursday", "11-12*")]: rec("A", "Alice"),              // 31 Dec, 11 PM
    [K(20261228, "Thursday", "12-1*")]: rec("B", "Bob"),                 // starts 1 Jan, 12 AM
    [K(20261130, "Monday", "12-1*")]: rec("C", "Carol"),                 // starts 1 Dec, 12 AM
    [K(20261130, "Monday", "11-12*")]: rec("D", "Dave"),                 // 30 Nov, 11 PM
  });
  const now = at("2027-01-20T00:00:00Z"), dec = STATS.monthReport(d, "2026-12", now), jan = STATS.monthReport(d, "2027-01", now);
  assert.deepEqual([dec.before.songSlots, dec.now.songSlots, jan.before.songSlots, jan.now.songSlots], [1, 2, 2, 1]);
  assert.equal(dec.weeks.reduce((n, w) => n + w.slots, 0), 2, "every slot is in exactly one week");
  assert.deepEqual(dec.weeks.map(w => w.from.slice(8) + "-" + w.to.slice(8)), ["01-06", "07-13", "14-20", "21-27", "28-31"]);
  assert.deepEqual([STATS.addMonths("2026-12", 1), STATS.addMonths("2027-01", -1)], ["2027-01", "2026-12"]);
});

test("a month's counts leave out holds and no-shows, list the no-shows, and count what isn't wrapped up", () => {
  const gone = K(20261207, "Monday", "6-7"), fin = K(20261207, "Tuesday", "6-7"), soon = K(20261228, "Wednesday", "6-7");
  const d = data({
    [gone]: rec("Tum Hi Ho", "Frank", done), [fin]: rec("Tum Hi Ho", "Alice", { ...done, with: ["Bob"] }),
    [K(20261207, "Wednesday", "6-7")]: rec("Pehla Nasha", "Alice"),
    [K(20261207, "Thursday", "6-7")]: rec("Pehla Nasha", "Alice", { goal: null }),
    [K(20261207, "Friday", "6-7")]: rec("practice", "Carol", { goal: null }),
    [K(20261207, "Saturday", "6-7")]: rec("Setup", "Dave", { hold: true }),
    [soon]: rec("Pehla Nasha", "Bob"), [K(20261228, "Thursday", "6-7")]: rec("Setup", "Dave", { hold: true }),
  }, { [gone]: "Saumitra" });
  const r = STATS.monthReport(d, "2026-12");
  assert.deepEqual(r.now, { songSlots: 3, practice: 1, songs: 2, members: 3, closed: 1, done: 1, noGoal: 1 });
  assert.deepEqual([r.current, r.open, r.noShows, r.done, r.next], [true, 1, [gone], [fin], [soon]]);
  const nov = STATS.monthReport(d, "2026-11");
  assert.deepEqual([nov.current, nov.now.songSlots, nov.weeks.length, nov.stuck, nov.quiet, nov.noShows, nov.next], [false, 0, 6, [], [], [], []], "an empty month");
});

test("past months use statuses as of their end: later slots and later months don't change them", () => {
  const d = data({
    // stuck by the end of November, sorted out in December
    [K(20261109, "Monday", "6-7")]: rec("Stuck", "Alice", partly), [K(20261116, "Monday", "6-7")]: rec("Stuck", "Alice", partly),
    [K(20261123, "Monday", "6-7")]: rec("Stuck", "Alice", partly), [K(20261207, "Monday", "6-7")]: rec("Stuck", "Alice", done),
    // last played 3 November, back in December
    [K(20261102, "Tuesday", "6-7")]: rec("Quiet", "Bob", done), [K(20261221, "Monday", "6-7")]: rec("Quiet", "Bob", done),
    // already quiet before November
    [K(20261005, "Monday", "6-7")]: rec("Long gone", "Bob", done),
    [K(20261123, "Tuesday", "6-7")]: rec("Fine", "Bob", done),
  });
  const names = l => l.map(x => x.name), nov = STATS.monthReport(d, "2026-11"), dec = STATS.monthReport(d, "2026-12");
  assert.deepEqual([names(nov.stuck), names(nov.quiet)], [["Stuck"], ["Quiet"]]);
  assert.deepEqual([names(dec.stuck), names(dec.quiet)], [[], ["Fine", "Stuck"]]);
});

test("Reports page: opens on this month 'so far', steps back to the first booking and forward to now", () => {
  const c = portal("Niyati", { server: true, reviewer: "Niyati", tab: "review", revTab: "reports", bookings: {
    [K(20261221, "Monday", "6-7")]: rec("Tum Hi Ho", "Bob", { ...partly, with: ["Alice"] }), [K(20261123, "Monday", "6-7")]: rec("Tum Hi Ho", "Bob", { goal: null }) } });
  let v = c.renderVals();
  assert.deepEqual([v.repTitle, v.repPrev, v.repNext, v.repLists.map(l => l.title)], ["December 2026 · so far", "Nov 2026", "", ["Became stuck", "Went quiet", "No-shows", "Goals done", "Coming up"]]);
  assert.deepEqual(v.repTiles.map(t => t.value), ["1", "1", "2", "0 of 1", "0"]);
  assert.match(v.repNoGoal, /^1 song slot .*weren't tracked/);
  v.onRepPrev();
  v = c.renderVals();
  assert.deepEqual([v.repTitle, v.repPrev, v.repNext, v.repLists.length], ["November 2026", "", "Dec 2026", 4]);
  v.onRepNext();
  assert.equal(c.state.revMonth, null, "back on the current month, so it moves on by itself");
  const empty = portal("Niyati", { server: true, reviewer: "Niyati", tab: "review", revTab: "reports" }).renderVals();
  assert.deepEqual([empty.repPrev, empty.repTiles[0].value, empty.repTiles[3].value], ["", "0", "none wrapped up"]);
});

test("the email's link opens that month for reviewers only", () => {
  const real = [globalThis.location, globalThis.history];
  const open = (c, search) => { globalThis.location = { search, pathname: "/portal" }; globalThis.history = { replaceState() {} }; c.openReportLink(); return [c.state.tab, c.state.revTab, c.state.revMonth]; };
  const gensec = () => portal("Niyati", { server: true, reviewer: "Niyati" });
  try {
    assert.deepEqual(open(gensec(), "?review=2026-11"), ["review", "reports", "2026-11"]);
    for (const bad of ["?review=2027-01", "?review=2026-13", "?review=<b>", ""]) assert.equal(open(gensec(), bad)[0], "mine", bad);
    assert.equal(open(portal("Alice", { server: true }), "?review=2026-11")[0], "mine");
  } finally { [globalThis.location, globalThis.history] = real; }
});

/* ---------- people and semesters ---------- */
const ACAD = new Function(code.match(/const ACAD_EVENTS = \[[\s\S]*?\n\];/)[0] + "\nreturn ACAD_EVENTS;")();

test("semesters: exams within 30 days close the same one; the next starts the day after; the last stays open", () => {
  assert.deepEqual(STATS.semesters(ACAD), [{ from: "2026-11-26", to: "2027-04-08", name: "Spring 2027" }, { from: "2026-07-13", to: "2026-11-25", name: "Autumn 2026" }]);
  const on = iso => STATS.semesters(ACAD, at(iso))[0].from;
  assert.equal(on("2026-11-25T18:29:00Z"), "2026-07-13", "25 Nov, 11:59 PM in India");
  assert.equal(on("2026-11-25T18:30:00Z"), "2026-11-26", "26 Nov, 12 AM in India");
  assert.deepEqual(STATS.semesters(ACAD, at("2027-05-01T00:00:00Z"))[0], { from: "2027-04-09", to: null, name: "Autumn 2027" });
});

test("hours: one per slot for the booker and each player, practice apart, holds and no-shows left out", () => {
  const gone = K(20261221, "Friday", "6-7");
  const d = data({
    [K(20261221, "Monday", "6-7")]: rec("Tum Hi Ho", "Bob", { ...partly, with: ["Alice", "Bob"] }),
    [K(20261221, "Tuesday", "6-7")]: rec("tum hi ho", "Alice"),
    [K(20261221, "Wednesday", "6-7")]: rec("Old Song", "Alice", { goal: null }),
    [K(20261221, "Thursday", "6-7")]: rec("practice", "Alice", { goal: null, with: ["Zed"] }),
    [K(20261221, "Saturday", "6-7")]: rec("Setup", "Alice", { hold: true }),
    [gone]: rec("Pehla Nasha", "Alice"),
    [K(20261116, "Wednesday", "11-12*")]: rec("Last term", "Alice", done), // 18 Nov
    [K(20261123, "Wednesday", "11-12*")]: rec("Last term", "Alice", done), // 25 Nov, 11 PM: still Autumn
    [K(20261123, "Wednesday", "12-1*")]: rec("New term", "Alice", done),   // 26 Nov, 12 AM: Spring
  }, { [gone]: "Divya" });
  const [spring, autumn] = STATS.semesters(ACAD).map(s => STATS.span(s.from, s.to));
  assert.deepEqual(STATS.hoursTable(d, ["Zoe", "Bob", "Alice"], spring), [
    { name: "Alice", songs: 3, songHours: 4, practiceHours: 1 }, { name: "Bob", songs: 1, songHours: 1, practiceHours: 0 }, { name: "Zoe", songs: 0, songHours: 0, practiceHours: 0 }], "by name, with zeros");
  assert.deepEqual(STATS.hoursTable(d, ["Alice"], autumn)[0].songHours, 2);
  const p = STATS.personStats(d, "Alice", spring);
  assert.deepEqual(p.songs.map(s => [s.name, s.hours, s.result]), [["New term", 1, "done"], ["Old Song", 1, "untracked"], ["tum hi ho", 2, "partly"]], "the latest wrapped-up result");
  assert.deepEqual([p.songHours, p.practiceHours], [4, 1], "same as the report");
  assert.deepEqual(STATS.bookedBy(d, "Alice", spring).map(x => x.result), ["noshow", "untracked", "open", "done"], "only slots they booked; the no-show is listed");
  assert.deepEqual(STATS.personStats(d, "Alice", STATS.monthSpan("2026-11")).songHours, 3);
});

test("the part left over most often evens out case and punctuation, and ignores done slots and no-shows", () => {
  const x = (left, result = "partly") => ({ left, result });
  assert.deepEqual(STATS.mostLeft([x("Outro"), x("bridge!"), x("Bridge", "missed"), x("outro", "noshow"), x("outro", "done")]), { text: "bridge!", count: 2 });
  assert.equal(STATS.mostLeft([x("")]), null);
});

test("People: search, flags still to review, last review; tapping a name in the report opens their semester", () => {
  const a = K(20261221, "Monday", "6-7"), review = { id: 1, kind: "noshow", member: "Bob", slot_keys: [a], note: "spoke", reviewer: "Jaeden", created_at: "2026-12-28T06:30:00Z" };
  const c = portal("Niyati", { server: true, reviewer: "Niyati", tab: "review", revTab: "people", noShows: { [a]: "Saumitra" }, bookings: { [a]: rec("Tum Hi Ho", "Bob"), [K(20261221, "Tuesday", "6-7")]: rec("Tum Hi Ho", "Alice") } });
  let v = c.renderVals();
  assert.deepEqual(v.revPeople.map(p => [p.name, p.songs, p.last, p.flags]), [["Alice", "1 song", "not reviewed yet", ""], ["Bob", "0 songs", "not reviewed yet", "no-show: 1 slot"]]);
  c.setState({ reviews: [review] });
  v.onRevQuery({ target: { value: " bo" } });
  v = c.renderVals();
  assert.deepEqual(v.revPeople.map(p => [p.name, p.last, p.flags]), [["Bob", "last review 28 Dec 2026", ""]]);
  c.setState({ revTab: "reports", repView: "semester" });
  v = c.renderVals();
  assert.deepEqual([v.onRevSem, v.onRevReports, v.semTitle, v.semRows.length], [true, false, "Spring 2027 · so far", 2]);
  v.onSem({ target: { value: "2026-07-13" } });
  assert.equal(c.renderVals().semDates, "13 Jul 2026 to 25 Nov 2026");
  c.renderVals().semRows.find(r => r.name === "Bob").onOpen();
  v = c.renderVals();
  assert.deepEqual([v.onRevPerson, v.perName, v.perSem, v.semValue], [true, "Bob", true, "2026-07-13"]);
});

test("member page: a month against the one before, their slots with goals, and the last note", () => {
  const c = portal("Niyati", { server: true, reviewer: "Niyati", tab: "review", revTab: "people", revPerson: "Bob",
    reviews: [{ id: 2, kind: "wrap", member: "Bob", note: "newer", reviewer: "Jaeden", created_at: "2026-12-28T06:30:00Z" }, { id: 1, kind: "wrap", member: "Bob", note: "older", reviewer: "Jaeden", created_at: "2026-12-01T06:30:00Z" }],
    bookings: { [K(20261221, "Monday", "6-7")]: rec("Tum Hi Ho", "Bob", partly), [K(20261123, "Tuesday", "6-7")]: rec("Tum Hi Ho", "Alice", { with: ["Bob"] }) } });
  let v = c.renderVals();
  assert.deepEqual([v.perTitle, v.perNext, v.perTiles.map(t => t.value + " / " + t.before)], ["December 2026 · so far", "", ["1 / Nov 2026: 1", "1 / Nov 2026: 1", "0 / Nov 2026: 0"]]);
  assert.deepEqual(v.perSlots.map(s => [s.goal, s.result, s.left]), [["full run", "Partly", "bridge"]]);
  assert.deepEqual(v.perResults.map(r => r.label + " " + r.n), ["Done 0", "Partly 1", "Missed 0", "Not wrapped up 0", "No-show 0"]);
  assert.deepEqual(v.perNotes.map(n => n.note), ["newer"]);
  v.onPerPrev();
  v = c.renderVals();
  assert.deepEqual([v.perTitle, v.perSlots.length, v.perSongs[0].result], ["November 2026", 0, "Not wrapped up"], "they played, but Alice booked it");
});

test("member page: a semester's notes; a note written later still belongs to the semester it's about", async () => {
  const note = (id, extra) => ({ id, kind: "wrap", member: "Bob", note: "n" + id, semester: null, reviewer: "Jaeden", created_at: "2026-12-10T06:30:00Z", ...extra });
  const c = portal("Niyati", { server: true, reviewer: "Niyati", tab: "review", revTab: "people", revPerson: "Bob", perView: "semester",
    bookings: { [K(20261221, "Monday", "6-7")]: rec("Tum Hi Ho", "Bob", partly) },
    reviews: [note(5, { member: "Alice" }), note(4, { note: null }), note(3, { kind: "semester", semester: "2026-07-13" }), note(2), note(1, { created_at: "2026-11-01T06:30:00Z" })] });
  c.db = fakeDb();
  let v = c.renderVals();
  assert.deepEqual([v.perNotes.map(n => n.note), v.perLeft, v.perBars.map(b => b.label + b.n)], [["n2"], "bridge · 1 slot", ["Nov0", "Dec1"]]);
  await v.onPerSave();
  assert.deepEqual([c.renderVals().perErr, c.db.calls.length], ["Write a note first", 0]);
  v.onPerDraft({ target: { value: "good term" } });
  await c.renderVals().onPerSave();
  assert.deepEqual(c.db.calls, [{ kind: "semester", member: "Bob", semester: "2026-11-26", note: "good term" }]);
  v = c.renderVals();
  assert.deepEqual([v.perNotes.map(n => [n.note, n.canUndo]), v.perDraft], [[["good term", true], ["n2", false]], ""]);
  c.setState({ revSem: "2026-07-13" });
  assert.deepEqual(c.renderVals().perNotes.map(n => n.note), ["n3", "n1"]);
});
