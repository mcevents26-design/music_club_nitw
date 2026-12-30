// The club's booking rules and the counts built on them: which slots count, what a song is, what gets flagged.
// One file so the portal and the monthly email can't disagree. The page loads it as a plain script (globalThis.MC_STATS),
// Node with require(). Nothing here touches the page or the database.
(() => {
const DAY = 864e5, HOUR = 36e5, IST = 330 * 60000;
const DAY_NAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const TIMES = ["9-10","10-11","11-12","12-1","1-2","2-3","3-4","4-5","5-6","6-7","7-8","8-9","9-10*","10-11*","11-12*","12-1*"];
// Song names are free text, so "Hotel California" and "hotel california " are the same song.
// spaces, punctuation and emoji don't count: "tilak 💥" = "Tilak!" = "tilak". Same list as song_key() in supabase-song-key.sql
// eslint-disable-next-line no-useless-escape, no-misleading-character-class -- must stay the same list as the SQL
const songWords = s => (s || "").toLowerCase().replace(/[\s!-\/:-@\[\\\]^_`{-~☀-➿️‍\u{1F000}-\u{1FAFF}]+/gu, " ").trim();
// one song if only spaces or doubled letters differ: "NainaMorey" = "Naina Morey", "kannulo" = "kanulo". Same rule as song_key() in supabase-song-dedupe.sql
const songKey = s => songWords(s).replace(/ /g, "").replace(/(.)\1+/gu, "$1");
// any name containing practice, reel shoot, recording, meet… is a slot, not a song: it never gets a song id
const notSong = s => /(^| )(practice|personal|session|slot|solo|self|individual|recording|record|shooting|shoot|reel|reels|video|meet|meeting|meetup)( |$)/.test(songWords(s));

// A booking's song: by id once the songs table exists, by normalized name before that.
function songIdent(rec, songs) {
  // a booking saved without an id still joins its song if the name is on the list
  const s = rec.songId ? songs.find(x => x.id === rec.songId) : songs.find(x => songKey(x.name) === songKey(rec.song));
  const id = rec.songId || (s && s.id);
  if (id) return { key: "id:" + id, id, name: s ? s.name : (rec.song || "").trim() };
  return { key: songKey(rec.song), id: null, name: (rec.song || "").trim() };
}

// when a slot ends, as a real moment: TIMES[0] starts 9 AM IST, each slot is 1h. Keys are "w<monday>|<day>|<slot>"
/** @returns {any} a Date, or null for a key that isn't a slot */
function slotEnd(k) {
  const [wk, day, t] = k.split("|");
  if (!t || wk[0] !== "w") return null;
  const m = +wk.slice(1), di = DAY_NAMES.indexOf(day);
  return new Date(Date.UTC(Math.floor(m / 10000), Math.floor(m / 100) % 100 - 1, m % 100 + di, 9 + TIMES.indexOf(t) + 1) - IST);
}

// "Needs attention": the last 4 weeks of ended slots, one flag per person or song, each listing the slots behind it.
// Holds are ignored; practice slots and slots without a goal count only for no-shows.
// d = { bookings, noShows, songs }; now can be a past moment, for past months.
// One partly or missed slot is never a flag, and a no-show slot never also counts as not wrapped up
function slotFlags(d, now = Date.now()) {
  const recent = Object.entries(d.bookings).map(([key, rec]) => ({ key, rec, end: slotEnd(key) }))
    .filter(x => x.rec && !x.rec.hold && x.end && x.end <= now && x.end >= now - 28 * DAY)
    .sort((a, b) => b.end - a.end); // newest first
  const goalSlot = x => !!x.rec.goal && !notSong(x.rec.song);
  const byBooker = list => list.reduce((m, x) => { (m[x.rec.by] = m[x.rec.by] || []).push(x.key); return m; }, {});
  const flags = [];
  for (const [who, keys] of Object.entries(byBooker(recent.filter(x => d.noShows[x.key]))))
    flags.push({ kind: "noshow", who, keys });
  for (const [who, keys] of Object.entries(byBooker(recent.filter(x => goalSlot(x) && !x.rec.outcome && !d.noShows[x.key] && x.end <= now - DAY))))
    if (keys.length >= 2) flags.push({ kind: "wrap", who, keys });
  const bySong = {};
  for (const x of recent) if (goalSlot(x) && x.rec.outcome) (bySong[songIdent(x.rec, d.songs).key] = bySong[songIdent(x.rec, d.songs).key] || []).push(x);
  for (const list of Object.values(bySong)) {
    const last3 = list.slice(0, 3);
    if (last3.length === 3 && last3.every(x => x.rec.outcome !== "done"))
      flags.push({ kind: "stuck", song: songIdent(last3[0].rec, d.songs).name, keys: last3.map(x => x.key) });
  }
  return flags;
}

/* ---------- Review counts ---------- */

// the date in India, "2026-12-31"
const istDay = ms => new Date(+ms + IST).toISOString().slice(0, 10);

// Every slot that counts and ended after `from`, up to `to`. Holds and no-shows never count.
// day is the India date the slot starts on, so Monday's 12–1 AM slot is Tuesday. song is null for practice and personal slots
function counted(d, from, to) {
  return Object.entries(d.bookings).map(([key, rec]) => ({ key, rec, end: slotEnd(key) }))
    .filter(x => x.rec && !x.rec.hold && x.end && x.end > from && x.end <= to && !d.noShows[x.key])
    .map(x => ({ ...x, day: istDay(x.end - HOUR), song: notSong(x.rec.song) ? null : songIdent(x.rec, d.songs),
      people: [...new Set([x.rec.by, ...(x.rec.with || [])].filter(Boolean))] }))
    .sort((a, b) => b.end - a.end); // newest first
}

// practice slots count for members only. done is out of closed: song slots with a goal that were wrapped up.
// noGoal: song slots booked before Slot Goals, so nothing is known about their goals
function totals(slots) {
  const songs = slots.filter(x => x.song), closed = songs.filter(x => x.rec.goal && x.rec.outcome);
  return { songSlots: songs.length, practice: slots.length - songs.length, songs: new Set(songs.map(x => x.song.key)).size,
    members: new Set(slots.flatMap(x => x.people)).size, closed: closed.length, done: closed.filter(x => x.rec.outcome === "done").length,
    noGoal: songs.filter(x => !x.rec.goal).length };
}

// today and the 6 days before, against the 7 before that
function overview(d, now = Date.now()) {
  const slots = counted(d, now - 15 * DAY, now), dates = i => [...Array(7).keys()].map(n => istDay(now - (i + 6 - n) * DAY)); // oldest first
  const cur = dates(0), old = dates(7), on = day => slots.filter(x => x.song && x.day === day).length;
  return { now: totals(slots.filter(x => cur.includes(x.day))), before: totals(slots.filter(x => old.includes(x.day))),
    days: cur.map((day, i) => ({ day, now: on(day), before: on(old[i]) })) };
}

// one row per song with a slot in the last 28 days. Stuck songs first, then by name
function songRows(d, now = Date.now()) {
  const stuck = new Set(slotFlags(d, now).filter(f => f.kind === "stuck").map(f => songIdent(d.bookings[f.keys[0]], d.songs).key));
  const rows = {};
  for (const x of counted(d, now - 28 * DAY, now)) if (x.song && !rows[x.song.key])
    rows[x.song.key] = { key: x.song.key, name: x.song.name, last: x.key, next: null,
      status: stuck.has(x.song.key) ? "stuck" : x.end < now - 14 * DAY ? "quiet" : "ok" };
  for (const [key, rec] of Object.entries(d.bookings)) {
    if (!rec || rec.hold || !(slotEnd(key) > now) || notSong(rec.song)) continue;
    const row = rows[songIdent(rec, d.songs).key];
    if (row && (!row.next || slotEnd(key) < slotEnd(row.next))) row.next = key;
  }
  return Object.values(rows).sort((a, b) => Number(b.status === "stuck") - Number(a.status === "stuck") || a.name.localeCompare(b.name));
}

/* ---------- monthly report ---------- */
// months are "2026-12", in India time
const addMonths = (ym, n) => { const [y, m] = ym.split("-").map(Number); return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7); };
const monthStart = ym => Date.parse(ym + "-01T00:00:00Z") - IST; // 12 AM on the 1st

// One month against the month before. Statuses are as of the end of that month, or now for the current month.
// They use each slot's result as recorded today: nothing says when a slot was wrapped up
function monthReport(d, ym, now = Date.now()) {
  const start = monthStart(ym), asOf = Math.min(monthStart(addMonths(ym, 1)), now), current = istDay(now).slice(0, 7) === ym;
  const slots = counted(d, start, asOf), t = totals(slots), oldestFirst = (a, b) => slotEnd(a) - slotEnd(b);
  const booked = Object.entries(d.bookings).filter(([, rec]) => rec && !rec.hold).map(([key]) => key).filter(key => slotEnd(key));

  const weeks = []; // Monday to Sunday, cut at the edges of the month
  for (let ms = start; ms < asOf; ms += DAY) {
    const day = istDay(ms);
    if (!weeks.length || new Date(ms + IST).getUTCDay() === 1) weeks.push({ from: day, to: day, slots: 0 });
    const w = weeks[weeks.length - 1];
    w.to = day;
    w.slots += slots.filter(x => x.day === day).length;
  }

  const stuckAt = ms => new Set(songRows(d, ms).filter(r => r.status === "stuck").map(r => r.key));
  const before = stuckAt(start), stuck = songRows(d, asOf).filter(r => r.status === "stuck");
  // went quiet: played in the month or the 14 days before it, but not in the last 14 days of it. A stuck song is stuck, not quiet
  const last = {}, stuckNow = new Set(stuck.map(r => r.key));
  for (const x of counted(d, start - 14 * DAY, asOf)) if (x.song && !last[x.song.key]) last[x.song.key] = { key: x.song.key, name: x.song.name, last: x.key };
  const quiet = Object.values(last).filter(r => slotEnd(r.last) < asOf - 14 * DAY && !stuckNow.has(r.key)).sort((a, b) => a.name.localeCompare(b.name));

  return { ym, current, now: t, before: totals(counted(d, monthStart(addMonths(ym, -1)), start)),
    open: t.songSlots - t.noGoal - t.closed, weeks, quiet, stuck: stuck.filter(r => !before.has(r.key)),
    noShows: booked.filter(k => d.noShows[k] && slotEnd(k) > start && slotEnd(k) <= asOf).sort(oldestFirst),
    done: slots.filter(x => x.song && x.rec.goal && x.rec.outcome === "done").map(x => x.key).sort(oldestFirst),
    next: current ? booked.filter(k => slotEnd(k) > now).sort(oldestFirst) : [] };
}

const api = { TIMES, songWords, songKey, notSong, songIdent, slotEnd, slotFlags, istDay, counted, totals, overview, songRows, addMonths, monthStart, monthReport };
globalThis.MC_STATS = api;
if (typeof module !== "undefined") module.exports = api;
})();
