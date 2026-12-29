const nodemailer = require("nodemailer");
const path = require("path");
const { createClient } = require("@supabase/supabase-js");
const { pushTo } = require("./_push");
const { slotStart } = require("./_slots");

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const SMTP_HOST = process.env.SMTP_HOST || "smtp.gmail.com";
const SMTP_PORT = Number(process.env.SMTP_PORT) || 587;
const SMTP_USER = process.env.SMTP_USER;
const SMTP_PASS = process.env.SMTP_PASS;
const MAIL_FROM = process.env.MAIL_FROM || SMTP_USER;

// email colour by event type: meeting green, task purple, everything else orange
const TYPE_COLORS = {
  meeting: { a: "#2e9e5b", b: "#227a46", tint: "rgba(46,158,91,.15)", fg: "#5cc98a", label: "Meeting" },
  task: { a: "#8a4fd1", b: "#6a38a8", tint: "rgba(138,79,209,.15)", fg: "#b48ae8", label: "Task" },
  event: { a: "#d1682e", b: "#b8522a", tint: "rgba(209,104,46,.15)", fg: "#d1682e", label: "Event" }
};

const esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

// "today" if the event falls on the current IST calendar day, else "tomorrow"
// (the 24-hour reminder can fire for an event later the same day)
function dayLabel(eventDate, now) {
  const istToday = new Date(now.getTime() + 330 * 60000).toISOString().slice(0, 10);
  return eventDate === istToday ? "today" : "tomorrow";
}

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", process.env.ALLOWED_ORIGIN || "");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.status(200).end();
  if (!SUPABASE_SERVICE_ROLE_KEY) return res.status(500).json({ error: "Missing service role key" });

  const sb = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
  const now = new Date();

  // band chats whose song has had no slot for 4 weeks go away; errors only mean supabase-band-chat.sql isn't run yet
  await sb.rpc("prune_band_chats").then(() => {}, () => {});

  const { data: events, error } = await sb.from("events").select("*").gte("event_date", now.toISOString().slice(0, 10));
  if (error) return res.status(500).json({ error: error.message });

  const transporter = nodemailer.createTransport({
    host: SMTP_HOST, port: SMTP_PORT, secure: SMTP_PORT === 465,
    auth: { user: SMTP_USER, pass: SMTP_PASS }
  });

  const { data: members } = await sb.from("members").select("name,email");
  const memberEmails = (members || []).reduce((m, r) => { if (r.email) m[r.name] = r.email; return m; }, {});
  const allEmails = Object.values(memberEmails).filter(Boolean);

  let sent = 0;
  for (const ev of events || []) {
    const evDateTime = new Date(`${ev.event_date}T${ev.event_time}+05:30`); // stored as IST; server runs UTC
    const diffMs = evDateTime.getTime() - now.getTime();
    const diffMin = diffMs / 60000;
    const diffHrs = diffMs / 3600000;

    let label = "";
    let flagCol = "";
    if (!ev.notified_1d && diffHrs > 0 && diffHrs <= 24) { label = dayLabel(ev.event_date, now); flagCol = "notified_1d"; }
    else if (!ev.notified_15m && diffMin > 0 && diffMin <= 15) { label = "in 15 minutes"; flagCol = "notified_15m"; }
    if (!label) continue;

    const recipients = ev.all_members ? allEmails : (ev.participants || []).filter(Boolean);
    if (!recipients.length) continue;

    const leadName = (ev.created_by && members ? (members.find(m => m.email && m.email.toLowerCase() === ev.created_by.toLowerCase()) || {}).name : null) || ev.created_by || "—";
    const meet = /^https:\/\/meet\.google\.com\/[\w-]+$/.test(ev.meet_link || "") ? ev.meet_link : "";
    const timeStr = ev.event_time ?ev.event_time.slice(0, 5) : "";
    const dateObj = new Date(ev.event_date + "T00:00");
    const dateFmt = dateObj.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric" });

    const whoList = ev.all_members ? "All members" : (ev.participants || []).map(p => { const m = members ? members.find(x => x.email && x.email.toLowerCase() === p.toLowerCase()) : null; return m ? m.name : p; }).join(", ") || "—";

    const gcalDate = ev.event_date.replace(/-/g, "");
    let gcalDates;
    if (timeStr) {
      const t = timeStr.replace(":", "") + "00";
      const [h, m] = timeStr.split(":").map(Number);
      const et = String(h + 1).padStart(2, "0") + String(m).padStart(2, "0") + "00";
      gcalDates = gcalDate + "T" + t + "/" + gcalDate + "T" + et;
    } else {
      gcalDates = gcalDate + "/" + gcalDate;
    }
    const gcalUrl = "https://calendar.google.com/calendar/render?action=TEMPLATE&text=" + encodeURIComponent(ev.title) + "&dates=" + gcalDates + "&details=" + encodeURIComponent((ev.description || "") + (meet ? "\n\nGoogle Meet: " + meet : "")) + (meet ? "&location=" + encodeURIComponent(meet) : "") + "&ctz=Asia/Kolkata";

    const subject = `Music Club: "${ev.title}" is ${label}`;
    const text = `${ev.title}\n\n${ev.description || "(no description)"}\n\nLead: ${leadName}\nWhen: ${dateFmt} at ${timeStr}\nWho: ${ev.all_members ? "All members" : (ev.participants || []).join(", ")}\n\nThis event is ${label}!${meet ? "\nGoogle Meet: " + meet : ""}\n\nAdd to Google Calendar: ${gcalUrl}`;
    const c = Object.hasOwn(TYPE_COLORS, ev.event_type) ? TYPE_COLORS[ev.event_type] : TYPE_COLORS.event;
    const html = `
<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#121211;font-family:'Segoe UI',Helvetica,Arial,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#121211;padding:40px 20px">
<tr><td align="center">
<table width="420" cellpadding="0" cellspacing="0" style="background:#1a1a19;border-radius:16px;overflow:hidden;border:1px solid rgba(243,241,236,.1)">
  <tr><td style="background:linear-gradient(135deg,${c.a} 0%,${c.b} 100%);padding:32px 36px;text-align:center">
    <img src="cid:mclogo" alt="Music Club NITW" width="64" height="64" style="width:64px;height:64px;border-radius:50%;border:2px solid rgba(255,255,255,.25);margin-bottom:12px;display:block;margin-left:auto;margin-right:auto">
    <h1 style="margin:0;font-size:22px;font-weight:700;color:#fff;letter-spacing:-.02em">Music Club NITW</h1>
    <p style="margin:6px 0 0;font-size:12px;color:rgba(255,255,255,.7);letter-spacing:.08em;text-transform:uppercase">${c.label} Reminder</p>
  </td></tr>
  <tr><td style="padding:36px">
    <h2 style="margin:0 0 6px;font-size:20px;color:#f3f1ec;font-weight:700">${esc(ev.title)}</h2>
    ${ev.description ? `<p style="margin:0 0 20px;font-size:14px;line-height:1.55;color:rgba(243,241,236,.65)">${esc(ev.description)}</p>` : `<div style="margin:0 0 20px"></div>`}
    <table width="100%" cellpadding="0" cellspacing="0" style="font-size:14px;color:#f3f1ec">
      <tr>
        <td style="padding:8px 12px 8px 0;color:rgba(243,241,236,.5);white-space:nowrap;vertical-align:top">When</td>
        <td style="padding:8px 0;font-weight:600">${dateFmt}${timeStr ? " · " + timeStr : ""}</td>
      </tr>
      <tr>
        <td style="padding:8px 12px 8px 0;color:rgba(243,241,236,.5);white-space:nowrap;vertical-align:top">Lead</td>
        <td style="padding:8px 0;font-weight:600">${esc(leadName)}</td>
      </tr>
      <tr>
        <td style="padding:8px 12px 8px 0;color:rgba(243,241,236,.5);white-space:nowrap;vertical-align:top">Who</td>
        <td style="padding:8px 0">${esc(whoList)}</td>
      </tr>
    </table>
    <div style="margin:20px 0 0;padding:14px;background:${c.tint};border-radius:8px;text-align:center;font-weight:600;font-size:15px;color:${c.fg}">
      This event is ${label}!
    </div>
    ${meet ? `<div style="margin:20px 0 0;text-align:center"><a href="${meet}" target="_blank" style="display:inline-block;padding:12px 28px;background:#1a73e8;color:#fff;font-size:14px;font-weight:600;text-decoration:none;border-radius:999px">Join Google Meet</a></div>` : ""}
    <div style="margin:20px 0 0;text-align:center">
      <a href="${gcalUrl}" target="_blank" style="display:inline-block;padding:12px 28px;background:${c.a};color:#fff;font-size:14px;font-weight:600;text-decoration:none;border-radius:999px">Add to Google Calendar</a>
    </div>
  </td></tr>
  <tr><td style="padding:0 36px 28px">
    <hr style="border:none;border-top:1px solid rgba(243,241,236,.08);margin:0 0 18px">
    <p style="margin:0;font-size:11px;color:rgba(243,241,236,.25);text-align:center">Music Club &middot; NIT Warangal &middot; musicclub.nitw@gmail.com</p>
  </td></tr>
</table>
</td></tr>
</table>
</body></html>`;

    try {
      await transporter.sendMail({
        from: MAIL_FROM, bcc: recipients, subject, text, html,
        attachments: [{ filename: "logo.png", path: path.join(__dirname, "..", "assets", "logo.png"), cid: "mclogo" }]
      });
      await sb.from("events").update({ [flagCol]: true }).eq("id", ev.id);
      const pushNames = ev.all_members ? (members || []).map(m => m.name)
        : (members || []).filter(m => m.email && (ev.participants || []).some(p => p.toLowerCase() === m.email.toLowerCase())).map(m => m.name);
      await pushTo(sb, pushNames, { title: `${c.label} ${label}: ${ev.title}`, body: dateFmt + (timeStr ? " · " + timeStr : ""), tag: "event-" + ev.id });
      sent++;
    } catch (e) { console.error("Notify error:", ev.id, e.message); }
  }

  // jam slot reminders: email the booker + players once, when their slot is <= 1h away
  const lastWeek = new Date(now.getTime() - 8 * 864e5);
  const minWeek = lastWeek.getUTCFullYear() * 10000 + (lastWeek.getUTCMonth() + 1) * 100 + lastWeek.getUTCDate();
  let slotsSent = 0;
  const { data: slots, error: slotErr } = await sb.from("bookings").select("*").eq("notified", false).gte("week", minWeek);
  if (slotErr) console.error("Slot query error:", slotErr.message);
  for (const b of slots || []) {
    if (b.hold) continue; // a manager's hold, nobody to remind
    const start = slotStart(b.week, b.day, b.slot);
    const mins = Math.round((start.getTime() - now.getTime()) / 60000);
    if (!(mins > 0 && mins <= 60)) continue;

    const names = [b.booked_by, ...(b.players || [])];
    const recipients = names.map(n => memberEmails[n]).filter(Boolean);
    if (!recipients.length) continue;

    const timeFmt = start.toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" });
    const when = `${b.day}, ${timeFmt} (in ${mins} min)`;
    const subject = `Music Club: your jam slot starts at ${timeFmt}`;
    const text = `Your jam room slot is coming up.\n\nSong: ${b.song}\n${b.goal ? `Goal: ${b.goal}\n` : ""}When: ${when}\nWho: ${names.join(", ")}\n\nSee you there!`;
    const html = `
<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#121211;font-family:'Segoe UI',Helvetica,Arial,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#121211;padding:40px 20px">
<tr><td align="center">
<table width="420" cellpadding="0" cellspacing="0" style="background:#1a1a19;border-radius:16px;overflow:hidden;border:1px solid rgba(243,241,236,.1)">
  <tr><td style="background:linear-gradient(135deg,#3d8dbd 0%,#2a6a94 100%);padding:32px 36px;text-align:center">
    <img src="cid:mclogo" alt="Music Club NITW" width="64" height="64" style="width:64px;height:64px;border-radius:50%;border:2px solid rgba(255,255,255,.25);margin-bottom:12px;display:block;margin-left:auto;margin-right:auto">
    <h1 style="margin:0;font-size:22px;font-weight:700;color:#fff;letter-spacing:-.02em">Music Club NITW</h1>
    <p style="margin:6px 0 0;font-size:12px;color:rgba(255,255,255,.7);letter-spacing:.08em;text-transform:uppercase">Jam Slot Reminder</p>
  </td></tr>
  <tr><td style="padding:36px">
    <h2 style="margin:0 0 20px;font-size:20px;color:#f3f1ec;font-weight:700">${esc(b.song)}</h2>
    <table width="100%" cellpadding="0" cellspacing="0" style="font-size:14px;color:#f3f1ec">
      ${b.goal ? `<tr><td style="padding:8px 12px 8px 0;color:rgba(243,241,236,.5);white-space:nowrap;vertical-align:top">Goal</td><td style="padding:8px 0">${esc(b.goal)}</td></tr>` : ""}
      <tr><td style="padding:8px 12px 8px 0;color:rgba(243,241,236,.5);white-space:nowrap;vertical-align:top">When</td><td style="padding:8px 0;font-weight:600">${esc(when)}</td></tr>
      <tr><td style="padding:8px 12px 8px 0;color:rgba(243,241,236,.5);white-space:nowrap;vertical-align:top">Who</td><td style="padding:8px 0">${esc(names.join(", "))}</td></tr>
    </table>
    <div style="margin:20px 0 0;padding:14px;background:rgba(61,141,189,.15);border-radius:8px;text-align:center;font-weight:600;font-size:15px;color:#7cb8db">
      Your jam slot starts in ${mins} minutes!
    </div>
  </td></tr>
  <tr><td style="padding:0 36px 28px">
    <hr style="border:none;border-top:1px solid rgba(243,241,236,.08);margin:0 0 18px">
    <p style="margin:0;font-size:11px;color:rgba(243,241,236,.25);text-align:center">Music Club &middot; NIT Warangal &middot; musicclub.nitw@gmail.com</p>
  </td></tr>
</table>
</td></tr>
</table>
</body></html>`;

    try {
      await transporter.sendMail({
        from: MAIL_FROM, bcc: recipients, subject, text, html,
        attachments: [{ filename: "logo.png", path: path.join(__dirname, "..", "assets", "logo.png"), cid: "mclogo" }]
      });
      await sb.from("bookings").update({ notified: true }).match({ week: b.week, day: b.day, slot: b.slot });
      await pushTo(sb, names, { title: `Jam slot in ${mins} min`, body: `${b.song} · ${timeFmt}` + (b.goal ? ` · goal: ${b.goal}` : ""), tag: `slot-${b.week}-${b.day}-${b.slot}` });
      slotsSent++;
    } catch (e) { console.error("Slot notify error:", b.week, b.day, b.slot, e.message); }
  }

  // after a slot: ask the people in it how it went, once, 0 to 3 hours after it ends. Push only, no email.
  // Errors only mean supabase-goals.sql isn't run yet
  let wrapsSent = 0;
  const { data: ended, error: wrapErr } = await sb.from("bookings").select("*").eq("wrap_notified", false).gte("week", minWeek);
  if (wrapErr) console.error("Wrap query error:", wrapErr.message);
  for (const b of ended || []) {
    if (b.hold || !b.goal || b.outcome || b.wrap_notified) continue;
    const sinceEnd = (now.getTime() - slotStart(b.week, b.day, b.slot).getTime()) / 60000 - 60; // minutes; slots are 1h
    if (!(sinceEnd >= 0 && sinceEnd <= 180)) continue;
    try {
      await pushTo(sb, [b.booked_by, ...(b.players || [])], { title: "How did the slot go?", body: `${b.song} · goal: ${b.goal}`, tag: `wrap-${b.week}-${b.day}-${b.slot}` });
      await sb.from("bookings").update({ wrap_notified: true }).match({ week: b.week, day: b.day, slot: b.slot });
      wrapsSent++;
    } catch (e) { console.error("Wrap notify error:", b.week, b.day, b.slot, e.message); }
  }

  // permanently delete minutes older than 4 months
  const cutoff = new Date();
  cutoff.setMonth(cutoff.getMonth() - 4);
  const cutoffDate = cutoff.toISOString().slice(0, 10);
  let purged = 0;
  try {
    const { data } = await sb.from("minutes").delete().lt("meeting_date", cutoffDate).select("id");
    purged = (data || []).length;
  } catch (e) { console.error("Minutes purge error:", e.message); }

  res.status(200).json({ checked: (events || []).length, sent, slotsSent, wrapsSent, purged });
};

Object.assign(module.exports, { dayLabel });
