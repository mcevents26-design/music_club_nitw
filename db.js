// Data layer for the Music Club portal.
//
// Two modes, same API:
//   • server mode  — Supabase (Google sign-in restricted to the institute domain)
//   • local mode   — this browser only, for demoing before the project exists
//
// Everything the UI needs goes through load() / save*() below, so the portal
// itself doesn't care which mode is running.

const LOCAL_KEY = "mc-portal-v1";
const cfg = (typeof window !== "undefined" && window.MC_SUPABASE) || {};
export const serverMode = !!(cfg.url && cfg.anonKey);

let sb = null;

async function client() {
  if (!serverMode) return null;
  if (sb) return sb;
  const { createClient } = await import("https://esm.sh/@supabase/supabase-js@2");
  sb = createClient(cfg.url, cfg.anonKey);
  return sb;
}

/* ---------- auth ---------- */

export async function currentUser() {
  if (!serverMode) return null;
  const c = await client();
  const { data } = await c.auth.getSession();
  const s = data.session;
  if (!s) return null;
  const email = s.user.email || "";
  if (cfg.allowedDomain && !email.toLowerCase().endsWith("@" + cfg.allowedDomain)) {
    await c.auth.signOut();
    return null;
  }
  return { email, name: s.user.user_metadata?.full_name || email.split("@")[0], id: s.user.id };
}

export async function signInWithGoogle() {
  const c = await client();
  return c.auth.signInWithOAuth({
    provider: "google",
    options: {
      redirectTo: window.location.href,
      queryParams: { hd: cfg.allowedDomain || "" } // nudges Google to the institute account
    }
  });
}

export async function sendEmailOtp(email) {
  const response = await fetch(new URL("./api/send-otp", window.location.href), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, redirectTo: window.location.href, supabaseAuth: true })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) return { data: null, error: new Error(data.error || "Failed to send OTP") };
  return { data, error: null };
}

export async function verifyEmailOtp(email, token) {
  const c = await client();
  return c.auth.verifyOtp({ email, token, type: "magiclink" });
}

export async function setPassword(password) {
  const c = await client();
  return c.auth.updateUser({ password });
}

export async function signInWithPassword(email, password) {
  const c = await client();
  return c.auth.signInWithPassword({ email, password });
}

export async function signOut() {
  if (!serverMode) return;
  const c = await client();
  await c.auth.signOut();
}

export function onAuthChange(fn) {
  if (!serverMode) return () => {};
  let off = () => {};
  client().then(c => {
    const { data } = c.auth.onAuthStateChange(() => fn());
    off = () => data.subscription.unsubscribe();
  });
  return () => off();
}

/* ---------- reads ---------- */

function localState() {
  try { return JSON.parse(localStorage.getItem(LOCAL_KEY) || "{}"); } catch (e) { return {}; }
}

// Minutes older than 4 months get permanently deleted.
function minutesCutoff() {
  const d = new Date();
  d.setMonth(d.getMonth() - 4);
  return d.toISOString().slice(0, 10);
}

// True once the songs table exists (supabase-songs.sql has been run). Until then
// bookings keep working on song names alone.
export let songsEnabled = false;

// Returns { members, bookings, profiles, minutes, songs } in the shape the portal uses.
export async function load() {
  if (!serverMode) {
    const s = localState();
    const cut = minutesCutoff();
    const kept = (s.moms || []).filter(m => m.date >= cut);
    if (kept.length !== (s.moms || []).length) saveLocal({ moms: kept });
    return {
      members: null, // portal falls back to its built-in roster
      bookings: s.bookings || {},
      profiles: s.profiles || {},
      minutes: kept,
      songs: []
    };
  }

  const c = await client();
  const cut = minutesCutoff();
  const [members, bookings, profiles, minutes, songs] = await Promise.all([
    c.from("members").select("name,branch,year,team,major_skill,minor_skill,vibe,email").order("name"),
    c.from("bookings").select("*"),
    c.from("profiles").select("member_name,major_skill,minor_skill,vibe"),
    c.from("minutes").select("id,meeting_date,title,audience,author,body").gte("meeting_date", cut).order("meeting_date", { ascending: false }),
    c.from("songs").select("id,name").order("name")
  ]);
  songsEnabled = !songs.error;

  const err = [members, bookings, profiles, minutes].find(r => r.error);
  if (err) throw err.error;

  const bookingMap = {};
  for (const b of bookings.data) {
    let w = b.week;
    // ponytail: old rows have relative week (0,1,-1…); convert to absolute Monday YYYYMMDD using created_at
    if (w < 10000 && b.created_at) {
      const d = new Date(b.created_at);
      const mon = new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7) + w * 7);
      w = mon.getFullYear() * 10000 + (mon.getMonth() + 1) * 100 + mon.getDate();
    }
    const key = (w ? "w" + w + "|" : "") + b.day + "|" + b.slot;
    bookingMap[key] = { song: b.song, songId: b.song_id || null, by: b.booked_by, with: b.players || [], ...(b.hold ? { hold: true } : {}) };
  }

  const profileMap = {};
  for (const p of profiles.data) {
    profileMap[p.member_name] = { major: p.major_skill, minor: p.minor_skill, vibe: p.vibe };
  }

  return {
    members: members.data.map(m => [m.name, m.branch, String(m.year), m.team, m.major_skill || "", m.minor_skill || "", m.vibe || "", m.email || ""]),
    bookings: bookingMap,
    profiles: profileMap,
    minutes: minutes.data.map(m => ({ id: String(m.id), date: m.meeting_date, title: m.title, audience: m.audience, author: m.author, body: m.body })),
    songs: songsEnabled ? songs.data : []
  };
}

/* ---------- writes ---------- */

function saveLocal(patch) {
  const s = localState();
  const next = { ...s, ...patch };
  try { localStorage.setItem(LOCAL_KEY, JSON.stringify(next)); } catch (e) {}
}

function parseKey(key) {
  const parts = key.split("|");
  return parts.length === 3
    ? { week: Number(parts[0].slice(1)), day: parts[1], slot: parts[2] }
    : { week: 0, day: parts[0], slot: parts[1] };
}

export async function saveBooking(key, rec) {
  if (!serverMode) return saveLocal({ bookings: { ...localState().bookings, [key]: rec } });
  const c = await client();
  const { week, day, slot } = parseKey(key);
  if (rec === null) {
    const { error } = await c.from("bookings").delete().match({ week, day, slot });
    if (error) throw error;
  } else {
    // notified resets so a moved or swapped slot gets its 1-hour reminder at the new time
    const row = { week, day, slot, song: rec.song, booked_by: rec.by, players: rec.with || [], notified: false };
    if (songsEnabled) row.song_id = rec.songId || null;
    if (rec.hold) row.hold = true; // needs supabase-holds.sql
    const { error } = await c.from("bookings")
      .upsert(row,
              { onConflict: "week,day,slot" });
    if (error) throw error;
  }
}

// Returns the id of the song with this name, creating it if it's new.
export async function ensureSong(name, by) {
  if (!serverMode || !songsEnabled) return null;
  const c = await client();
  // same rule as songKey() in the portal and song_key() in supabase-song-dedupe.sql
  // eslint-disable-next-line no-useless-escape, no-misleading-character-class -- emoji joiners are intentional; must stay identical to the SQL rule
  const key = name.toLowerCase().replace(/[\s!-\/:-@\[\\\]^_`{-~☀-➿️‍\u{1F000}-\u{1FAFF}]+/gu, "").replace(/(.)\1+/gu, "$1");
  const found = await c.from("songs").select("id").eq("name_key", key).maybeSingle();
  if (found.error) throw found.error;
  if (found.data) return found.data.id;
  const made = await c.from("songs").insert({ name: name.trim().replace(/\s+/g, " "), created_by: by }).select("id").single();
  if (made.error) {
    // someone else created it a moment ago
    const again = await c.from("songs").select("id").eq("name_key", key).maybeSingle();
    if (again.data) return again.data.id;
    // key rules out of sync (SQL not run yet): save the booking without an id rather than block it
    if (made.error.code === "23505") return null;
    throw made.error;
  }
  return made.data.id;
}

export async function saveProfile(name, p) {
  if (!serverMode) return saveLocal({ profiles: { ...localState().profiles, [name]: p } });
  const c = await client();
  const { error } = await c.from("profiles")
    .upsert({ member_name: name, major_skill: p.major, minor_skill: p.minor, vibe: p.vibe },
            { onConflict: "member_name" });
  if (error) throw error;
}

export async function addMinutes(entry) {
  if (!serverMode) return saveLocal({ moms: (localState().moms || []).concat([entry]) });
  const c = await client();
  const { error } = await c.from("minutes").insert({
    meeting_date: entry.date, title: entry.title, audience: entry.audience, author: entry.author, body: entry.body
  });
  if (error) throw error;
}

export async function deleteMinutes(id) {
  if (!serverMode) {
    const s = localState();
    saveLocal({ moms: (s.moms || []).filter(m => m.id !== id) });
    return;
  }
  const c = await client();
  const { error } = await c.from("minutes").delete().eq("id", id);
  if (error) throw error;
}

/* ---------- events ---------- */

export async function loadEvents() {
  if (!serverMode) return [];
  const c = await client();
  const { data, error } = await c.from("events").select("*").order("event_date").order("event_time");
  if (error) throw error;
  return data || [];
}

export async function addEvent(ev) {
  if (!serverMode) return;
  const c = await client();
  const { error } = await c.from("events").insert(ev);
  if (error) throw error;
}

/* ---------- phone notifications ---------- */

// public half of the push key pair; the private half is VAPID_PRIVATE_KEY on Vercel
const VAPID_PUBLIC = "BEHKeOH68XdH62ZIZCzKTMtbLM-Y5BEHg7rQxov1iQVuuwbKmwFkiNNr3xPY_tzUqPDJ4Fu-L-f2b5FZzPKa7g4";

// "on" | "off" | "blocked" | "ios-install" (iPhone needs Add to Home Screen first) | "unsupported"
export async function pushStatus() {
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent);
  const standalone = navigator.standalone || matchMedia("(display-mode: standalone)").matches;
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window))
    return ios && !standalone ? "ios-install" : "unsupported";
  if (!serverMode) return "unsupported";
  if (Notification.permission === "denied") return "blocked";
  const reg = await navigator.serviceWorker.getRegistration();
  const sub = reg && await reg.pushManager.getSubscription();
  return sub && Notification.permission === "granted" ? "on" : "off";
}

export async function enablePush(memberName) {
  const perm = await Notification.requestPermission();
  if (perm !== "granted") return perm === "denied" ? "blocked" : "off";
  await navigator.serviceWorker.register("sw.js");
  const reg = await navigator.serviceWorker.ready;
  const key = Uint8Array.from(atob(VAPID_PUBLIC.replace(/-/g, "+").replace(/_/g, "/")), ch => ch.charCodeAt(0));
  const sub = (await reg.pushManager.getSubscription()) || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  const c = await client();
  const { error } = await c.from("push_subs").upsert({ endpoint: sub.endpoint, member_name: memberName, sub: sub.toJSON() }, { onConflict: "endpoint" });
  if (error) throw error;
  return "on";
}

// a day manager emails everyone on a slot from the club address; returns how many got it
export async function sendSlotMessage(key, message) {
  if (!serverMode) throw new Error("Messages need the server");
  const c = await client();
  const { data } = await c.auth.getSession();
  const { week, day, slot } = parseKey(key);
  const res = await fetch(new URL("./api/slot-message", window.location.href), {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + (data.session?.access_token || "") },
    body: JSON.stringify({ week, day, slot, message })
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(out.error || "Couldn't send the message");
  return out.sent;
}

// Google Meet on the creator's OWN Google Calendar, so the creator hosts it (not a shared club login).
// Everyone invited goes on the guest list, so they join without waiting to be let in.
let googleClientId = null;

// Load Google's sign-in script and the client id ahead of time: the Google popup must open straight
// from the tap on "Generate", and browsers block popups that open after a wait.
export async function prepareMeet() {
  if (!serverMode || googleClientId) return;
  const r = await fetch(new URL("./api/create-event", window.location.href));
  googleClientId = (await r.json().catch(() => ({}))).client_id || null;
  if (googleClientId && !document.querySelector("script[data-gsi]")) {
    const sc = document.createElement("script");
    sc.src = "https://accounts.google.com/gsi/client";
    sc.async = true;
    sc.dataset.gsi = "1";
    document.head.appendChild(sc);
  }
}

// returns the Meet link. hint = the member's email, so Google suggests that account
export async function createMeet({ title, date, time, description, attendees, hint }) {
  const oauth = window.google && window.google.accounts && window.google.accounts.oauth2;
  if (!googleClientId || !oauth) throw new Error("Google isn't ready yet, try again in a second");
  // no await before this: it has to run inside the tap
  const token = await new Promise((ok, fail) => oauth.initTokenClient({
    client_id: googleClientId,
    scope: "https://www.googleapis.com/auth/calendar.events",
    hint,
    callback: r => r.error ? fail(new Error("Google said: " + r.error)) : ok(r.access_token),
    error_callback: e => fail(new Error(e.type === "popup_closed" ? "Google sign-in was closed" : "Google sign-in failed"))
  }).requestAccessToken());

  const [y, mo, d] = date.split("-").map(Number), [h, mi] = time.split(":").map(Number);
  const end = new Date(Date.UTC(y, mo - 1, d, h + 1, mi)).toISOString().slice(0, 16) + ":00"; // +1 hour, rolls over days
  const res = await fetch("https://www.googleapis.com/calendar/v3/calendars/primary/events?conferenceDataVersion=1&sendUpdates=none", {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({
      summary: title,
      description: description || "",
      start: { dateTime: `${date}T${time}:00`, timeZone: "Asia/Kolkata" },
      end: { dateTime: end, timeZone: "Asia/Kolkata" },
      attendees: [...new Set(attendees || [])].filter(Boolean).map(email => ({ email })),
      conferenceData: { createRequest: { requestId: "mc-" + Date.now() + "-" + Math.random().toString(36).slice(2), conferenceSolutionKey: { type: "hangoutsMeet" } } }
    })
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok || !out.hangoutLink) throw new Error("Couldn't create the Meet: " + ((out.error && out.error.message) || "no link returned"));
  return out.hangoutLink;
}

// emails + pushes everyone invited to a new event; the server checks the caller is a member
export async function notifyNewEvent(payload) {
  if (!serverMode) return;
  const c = await client();
  const { data } = await c.auth.getSession();
  await fetch(new URL("./api/notify-new-event", window.location.href), {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + (data.session?.access_token || "") },
    body: JSON.stringify(payload)
  });
}

export async function deleteEvent(id) {
  if (!serverMode) return;
  const c = await client();
  const { error } = await c.from("events").delete().eq("id", id);
  if (error) throw error;
}

/* ---------- band chats (supabase-band-chat.sql) ---------- */
// The database only hands back bands you're in and their messages, so nothing here filters.

export async function loadBands() {
  if (!serverMode) return [];
  const c = await client();
  const { data, error } = await c.from("bands").select("id,song_id,members,created_at");
  return error ? [] : data; // table missing = feature off, not an error
}

export async function createBand(songId, members, by) {
  const c = await client();
  const { data, error } = await c.from("bands").insert({ song_id: songId, members, created_by: by }).select("id").single();
  if (error) throw error;
  return data.id;
}

export async function loadMessages(bandId) {
  const c = await client();
  const { data, error } = await c.from("band_messages").select("id,author,body,created_at").eq("band_id", bandId).order("created_at").limit(500);
  if (error) throw error;
  return data;
}

// tagged = true when the message @-tags someone: the server then reads the saved message and
// notifies exactly the people tagged in it
export async function sendMessage(bandId, author, body, tagged) {
  const c = await client();
  const { data, error } = await c.from("band_messages").insert({ band_id: bandId, author, body }).select("id").single();
  if (error) throw error;
  if (tagged) {
    const { data: s } = await c.auth.getSession();
    fetch(new URL("./api/band-call", window.location.href), {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + (s.session?.access_token || "") },
      body: JSON.stringify({ band: bandId, message: data.id })
    }).catch(() => {});
  }
}

// A band's private call channel (only the band can join it). Returns { send, leave }.
export async function bandChannel(bandId, onMsg) {
  const c = await client();
  await c.realtime.setAuth(); // private channels check the member's login, not just the anon key
  const ch = c.channel("band-call:" + bandId, { config: { private: true } })
    .on("broadcast", { event: "sig" }, ({ payload }) => onMsg(payload))
    .subscribe();
  return {
    send: payload => ch.send({ type: "broadcast", event: "sig", payload }),
    leave: () => c.removeChannel(ch)
  };
}

// rings everyone else in the band on their phones; the server checks you're in the band
export async function ringBand(bandId) {
  const c = await client();
  const { data } = await c.auth.getSession();
  await fetch(new URL("./api/band-call", window.location.href), {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + (data.session?.access_token || "") },
    body: JSON.stringify({ band: bandId })
  });
}

// Live updates so a booking made on one phone shows up on everyone else's.
export async function subscribe(onChange) {
  if (!serverMode) return () => {};
  const c = await client();
  const ch = c.channel("mc-portal")
    .on("postgres_changes", { event: "*", schema: "public", table: "bands" }, onChange)
    .on("postgres_changes", { event: "INSERT", schema: "public", table: "band_messages" }, onChange)
    .on("postgres_changes", { event: "*", schema: "public", table: "bookings" }, onChange)
    .on("postgres_changes", { event: "*", schema: "public", table: "profiles" }, onChange)
    .on("postgres_changes", { event: "*", schema: "public", table: "minutes" }, onChange)
    .on("postgres_changes", { event: "*", schema: "public", table: "events" }, onChange)
    .on("postgres_changes", { event: "*", schema: "public", table: "songs" }, onChange)
    .subscribe();
  return () => c.removeChannel(ch);
}

// MC Recap '26: the signed-in member's own slides as blob URLs (the server only hands out yours)
export async function loadRecap() {
  if (!serverMode) return [];
  const c = await client();
  const { data } = await c.auth.getSession();
  const headers = { Authorization: "Bearer " + (data.session?.access_token || "") };
  const url = q => new URL("./api/recap" + q, window.location.href);
  const res = await fetch(url(""), { headers });
  if (!res.ok) return [];
  const { slides = [] } = await res.json();
  return Promise.all(slides.map(async name => {
    const r = await fetch(url("?slide=" + encodeURIComponent(name)), { headers });
    return { name, src: URL.createObjectURL(await r.blob()) };
  }));
}
