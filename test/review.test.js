// Review tab ("Member Portal.dc.html" and db.js): who sees it, and how its data is loaded and kept.
// Loads the portal's own script, so the rules tested are the ones the page runs.
const { test, mock, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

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
