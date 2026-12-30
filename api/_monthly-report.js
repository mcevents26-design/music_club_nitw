// Monthly report email for the GenSecs: last month's counts and a link to the Review tab. Sent from todays-slots.js on the 1st.
// The counts come from review-stats.js, the file the page uses, so both always agree. No names in it: email gets forwarded.
// Underscore prefix: Vercel doesn't expose this file as an endpoint.
const STATS = require("../review-stats.js");

const DAY = 864e5, PAGE = 1000;
const SITE = "https://" + (process.env.VERCEL_PROJECT_PRODUCTION_URL || "music-club-nitw.vercel.app");

// Supabase returns 1,000 rows at most, so read page by page. Any error stops the email: wrong counts are worse than none
async function allRows(page) {
  const rows = [];
  for (;;) {
    const { data, error } = await page().range(rows.length, rows.length + PAGE - 1);
    if (error) throw new Error(error.message);
    if (!data.length) return rows;
    rows.push(...data);
  }
}

// ym = "2026-12". Reads that month, the one before, and the weeks before that which decide which songs were stuck
async function loadReport(sb, ym) {
  const from = +STATS.istDay(STATS.monthStart(STATS.addMonths(ym, -1)) - 35 * DAY).replace(/-/g, "");
  const table = (name, cols) => allRows(() => sb.from(name).select(cols).gte("week", from).order("week").order("day").order("slot"));
  const [bookings, marks, songs] = await Promise.all([
    table("bookings", "week,day,slot,song,song_id,booked_by,players,hold,goal,outcome,leftover"),
    table("no_shows", "week,day,slot,marked_by"),
    allRows(() => sb.from("songs").select("id,name").order("id"))
  ]);
  const key = r => `w${r.week}|${r.day}|${r.slot}`;
  return STATS.monthReport({
    bookings: Object.fromEntries(bookings.map(b => [key(b), { song: b.song, songId: b.song_id || null, by: b.booked_by, with: b.players || [],
      hold: !!b.hold, goal: b.goal || null, outcome: b.outcome || null, leftover: b.leftover || null }])),
    noShows: Object.fromEntries(marks.map(r => [key(r), r.marked_by])), songs
  }, ym);
}

function reportEmail(r) {
  const month = ym => new Date(ym + "-01T00:00:00Z").toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
  const goals = t => t.closed ? `${t.done} of ${t.closed}` : "none wrapped up", slots = t => t.songSlots + t.practice;
  const title = month(r.ym), before = month(STATS.addMonths(r.ym, -1)), link = `${SITE}/portal?review=${r.ym}`;
  const compared = [["Slots booked", slots(r.now), slots(r.before)], ["Active songs", r.now.songs, r.before.songs],
    ["Active members", r.now.members, r.before.members], ["Goals done", goals(r.now), goals(r.before)]];
  const counts = [["Slots not wrapped up", r.open], ["Songs that became stuck", r.stuck.length], ["Songs that went quiet", r.quiet.length], ["No-shows", r.noShows.length]];
  const note = "Counted this morning. The page can change if someone wraps up a slot late.";
  const text = `Music Club report: ${title}\n\n` + compared.map(([l, v, b]) => `${l}: ${v} (${before}: ${b})`).join("\n") + "\n\n" +
    counts.map(([l, v]) => `${l}: ${v}`).join("\n") + `\n\nFull report: ${link}\n\n${note}`;
  const cell = "padding:10px 0;border-top:1px solid rgba(243,241,236,.08)";
  const row = (l, v, sub) => `<tr><td style="${cell};color:rgba(243,241,236,.7)">${l}</td><td style="${cell};text-align:right"><span style="font-weight:700;color:#f5c542">${v}</span>${sub ? `<div style="font-size:11px;color:rgba(243,241,236,.45)">${sub}</div>` : ""}</td></tr>`;
  const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#121211;font-family:'Segoe UI',Helvetica,Arial,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#121211;padding:32px 16px"><tr><td align="center">
<table width="100%" cellpadding="0" cellspacing="0" style="max-width:420px;background:#1a1a19;border-radius:16px;border:1px solid rgba(243,241,236,.1)"><tr><td style="padding:30px">
  <p style="margin:0 0 6px;font-size:12px;color:rgba(243,241,236,.5)">Music Club NITW &middot; monthly report</p>
  <h1 style="margin:0 0 18px;font-size:22px;color:#f3f1ec">${title}</h1>
  <table width="100%" cellpadding="0" cellspacing="0" style="font-size:14px;color:#f3f1ec">${compared.map(([l, v, b]) => row(l, v, `${before}: ${b}`)).join("")}${counts.map(([l, v]) => row(l, v, "")).join("")}</table>
  <p style="margin:24px 0"><a href="${link}" style="display:inline-block;padding:12px 20px;border-radius:999px;background:#d1682e;color:#fff;text-decoration:none;font-weight:600;font-size:14px">Open the full report</a></p>
  <p style="margin:0;font-size:12px;line-height:1.5;color:rgba(243,241,236,.45)">${note}</p>
</td></tr></table></td></tr></table></body></html>`;
  return { subject: `Music Club report: ${title}`, text, html };
}

// one email per reviewer; returns how many went out
async function sendMonthlyReport(sb, transporter, emailOf, ym) {
  const reviewers = await allRows(() => sb.from("reviewers").select("name").order("name"));
  const to = reviewers.map(r => emailOf[r.name]).filter(Boolean);
  if (!to.length) return 0;
  const mail = reportEmail(await loadReport(sb, ym));
  let sent = 0;
  for (const address of to) {
    try { await transporter.sendMail({ from: process.env.MAIL_FROM || process.env.SMTP_USER, to: address, ...mail }); sent++; }
    catch (e) { console.error("Monthly report error:", e.message); }
  }
  return sent;
}

module.exports = { sendMonthlyReport };
