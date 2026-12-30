// Progress page rules ("Member Portal.dc.html"): which slots get flagged, and what members see.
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

// Tuesday 29 Dec 2026, 12:00 IST
beforeEach(() => mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-29T06:30:00Z") }));
afterEach(() => mock.timers.reset());

const K = (monday, day, slot) => `w${monday}|${day}|${slot}`;
const rec = (song, by, extra) => ({ song, songId: null, by, with: [], goal: "full run", outcome: null, leftover: null, ...extra });
const portal = (user, bookings, noShows = {}) => { const c = new Component(); c.state = { ...c.state, user, bookings, noShows }; return c; };
const flags = c => c.slotFlags().map(f => ({ ...f }));

test("not wrapped up: flags the booker at 2 slots, a day after they end, within 4 weeks", () => {
  const a1 = K(20261221, "Monday", "6-7"), a2 = K(20261214, "Wednesday", "7-8");
  const c = portal("Saumitra", {
    [a1]: rec("Tum Hi Ho", "Alice", { with: ["Bob"] }),
    [a2]: rec("Pehla Nasha", "Alice"),
    [K(20261228, "Monday", "6-7")]: rec("Tum Hi Ho", "Alice"),         // ended 17 hours ago: too soon
    [K(20261123, "Monday", "6-7")]: rec("Tum Hi Ho", "Alice"),         // more than 4 weeks ago
    [K(20261228, "Tuesday", "6-7")]: rec("Tum Hi Ho", "Alice"),        // hasn't happened yet
    [K(20261221, "Tuesday", "6-7")]: rec("Event setup", "Alice", { hold: true }),
    [K(20261221, "Wednesday", "6-7")]: rec("Tum Hi Ho", "Alice", { goal: null }),   // booked before goals
    [K(20261221, "Thursday", "6-7")]: rec("practice session", "Alice"),
    [K(20261221, "Friday", "6-7")]: rec("Tum Hi Ho", "Carol", { with: ["Alice"] }), // counts against Carol, once
  });
  assert.deepEqual(flags(c), [{ kind: "wrap", who: "Alice", keys: [a1, a2] }], "exactly the two slots behind it, newest first");
});

test("one unwrapped, partly or missed slot is never a flag", () => {
  const c = portal("Saumitra", {
    [K(20261221, "Monday", "6-7")]: rec("Tum Hi Ho", "Alice"),
    [K(20261214, "Monday", "6-7")]: rec("Kun Faya Kun", "Bob", { outcome: "missed", leftover: "all of it" }),
    [K(20261207, "Monday", "6-7")]: rec("Kun Faya Kun", "Bob", { outcome: "partly", leftover: "bridge" }),
  });
  assert.deepEqual(flags(c), []);
});

test("no-show: flags the booker at 1, on any booking that isn't a hold, and that slot isn't also 'not wrapped up'", () => {
  const d1 = K(20261221, "Monday", "6-7"), d2 = K(20261214, "Monday", "6-7"), p = K(20261221, "Saturday", "8-9");
  const c = portal("Saumitra", {
    [d1]: rec("Tum Hi Ho", "Dave"),
    [d2]: rec("Pehla Nasha", "Dave"),                          // also unwrapped, but only one besides the no-show
    [p]: rec("practice session", "Erin", { goal: null }),
  }, { [d1]: "Saumitra", [p]: "Joshua" });
  assert.deepEqual(flags(c), [
    { kind: "noshow", who: "Erin", keys: [p] },
    { kind: "noshow", who: "Dave", keys: [d1] },
  ], "one slot, one flag: Dave has no 'not wrapped up' flag");
});

test("stuck: the song's last 3 closed slots all partly or missed flags the song, not a person", () => {
  const s1 = K(20261221, "Monday", "6-7"), s2 = K(20261214, "Friday", "6-7"), s3 = K(20261214, "Monday", "6-7");
  const c = portal("Chivukula Vydik", {
    [s1]: rec("Kun Faya Kun", "Alice", { outcome: "partly", leftover: "bridge" }),
    [s2]: rec("kun faya kun!", "Bob", { outcome: "missed", leftover: "everything" }),
    [s3]: rec("Kun Faya Kun", "Alice", { outcome: "partly", leftover: "outro" }),
    [K(20261207, "Monday", "6-7")]: rec("Kun Faya Kun", "Alice", { outcome: "done" }),   // older than the last 3
    [K(20261221, "Tuesday", "6-7")]: rec("Tilak", "Bob", { outcome: "partly", leftover: "x" }),
    [K(20261214, "Tuesday", "6-7")]: rec("Tilak", "Bob", { outcome: "done" }),
    [K(20261207, "Tuesday", "6-7")]: rec("Tilak", "Bob", { outcome: "missed", leftover: "x" }),
  });
  assert.deepEqual(flags(c), [{ kind: "stuck", song: "Kun Faya Kun", keys: [s1, s2, s3] }]);
});

test("members see goal history for their songs only, with no flags or no-show marks", () => {
  const mine = K(20261221, "Monday", "6-7"), theirs = K(20261221, "Tuesday", "6-7");
  const bookings = { [mine]: rec("Tum Hi Ho", "Bob", { with: ["Alice"] }), [theirs]: rec("Pehla Nasha", "Carol"),
    [K(20261214, "Monday", "6-7")]: rec("Tum Hi Ho", "Bob") };
  const member = portal("Alice", bookings, { [mine]: "Saumitra" });
  member.setState({ progOpen: member.songIdent(bookings[mine]).key });
  const v = member.renderVals();
  assert.equal(v.progTracker, false);
  assert.deepEqual(v.flags, []);
  assert.deepEqual(v.progSongs.map(s => s.name), ["Tum Hi Ho"], "only songs they play in");
  assert.equal(v.progSongs[0].slots.length, 2, "the whole song's history, not just their own slots");
  assert.ok(v.progSongs[0].slots.every(x => !x.noShow && !x.canMark), "no marks, no mark button");

  const manager = portal("Saumitra", bookings, { [mine]: "Saumitra" });
  const mv = manager.renderVals();
  assert.equal(mv.progTracker, true);
  assert.deepEqual(mv.progSongs.map(s => s.name).sort(), ["Pehla Nasha", "Tum Hi Ho"], "managers see every song");
  assert.deepEqual(mv.flags.map(f => f.title), ["Bob"]);
  assert.equal(mv.flags[0].slots[0].canMessage, true, "Monday's manager can message a Monday slot");
});

test("only that day's manager gets Message; the text is about the slot and editable before sending", () => {
  const k = K(20261221, "Monday", "6-7");
  const other = portal("Joshua", { [k]: rec("Tum Hi Ho", "Bob") }, { [k]: "Saumitra" }); // Saturday's manager
  const row = other.renderVals().flags[0].slots[0];
  assert.equal(row.canMessage, false);
  assert.equal(row.msgNote, "only Monday's manager can message this slot");

  const mon = portal("Saumitra", { [k]: rec("Tum Hi Ho", "Bob") }, { [k]: "Saumitra" });
  mon.renderVals().flags[0].slots[0].onMessage();
  assert.equal(mon.state.msgText, "Looks like nobody made it to the Tum Hi Ho slot on Monday 21 Dec. If plans change, please drop it early so another band can use the hour.");
  assert.equal(mon.state.msgSent, false, "opens the box, sends nothing");
});
