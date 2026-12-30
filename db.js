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

// Supabase returns 1,000 rows at most per request, so tables that keep growing are read page by page until none are left.
// page(from) runs one request starting at that row; it must sort by a unique key, or rows could repeat or go missing.
export async function allRows(page) {
  const rows = [];
  for (;;) {
    const { data, error } = await page(rows.length);
    if (error) throw error;
    if (!data.length) return rows;
    rows.push(...data);
  }
}
const PAGE = 1000;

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
    allRows(from => c.from("bookings").select("*").order("week").order("day").order("slot").range(from, from + PAGE - 1)),
    c.from("profiles").select("member_name,major_skill,minor_skill,vibe"),
    c.from("minutes").select("id,meeting_date,title,audience,author,body").gte("meeting_date", cut).order("meeting_date", { ascending: false }),
    c.from("songs").select("id,name").order("name")
  ]);
  songsEnabled = !songs.error;

  const err = [members, profiles, minutes].find(r => r.error);
  if (err) throw err.error;

  const bookingMap = {};
  for (const b of bookings) {
    let w = b.week;
    // ponytail: old rows have relative week (0,1,-1…); convert to absolute Monday YYYYMMDD using created_at
    if (w < 10000 && b.created_at) {
      const d = new Date(b.created_at);
      const mon = new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7) + w * 7);
      w = mon.getFullYear() * 10000 + (mon.getMonth() + 1) * 100 + mon.getDate();
    }
    const key = (w ? "w" + w + "|" : "") + b.day + "|" + b.slot;
    bookingMap[key] = { song: b.song, songId: b.song_id || null, by: b.booked_by, with: b.players || [], ...(b.hold ? { hold: true } : {}),
      goal: b.goal || null, outcome: b.outcome || null, leftover: b.leftover || null };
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
    // notified resets so a moved or swapped slot gets its 1-hour reminder at the new time.
    // goal, outcome and leftover are always written (null when absent): this is an upsert, so a left-out column
    // would keep the old row's value and a swap would leave one song's goal on the other (needs supabase-goals.sql)
    const row = { week, day, slot, song: rec.song, booked_by: rec.by, players: rec.with || [], notified: false,
      goal: rec.goal || null, outcome: rec.outcome || null, leftover: rec.leftover || null, wrap_notified: false };
    if (songsEnabled) row.song_id = rec.songId || null;
    if (rec.hold) row.hold = true; // needs supabase-holds.sql
    const { error } = await c.from("bookings")
      .upsert(row,
              { onConflict: "week,day,slot" });
    if (error) throw error;
  }
}

// Records how an ended slot went: outcome "done" | "partly" | "missed", leftover = what's still to do.
// The database checks it's your slot (booker, player or that day's manager) and that it has ended.
export async function closeSlot(key, outcome, leftover) {
  const left = outcome === "done" ? null : (leftover || "").trim() || null;
  if (!serverMode) {
    const all = localState().bookings || {};
    if (all[key]) saveLocal({ bookings: { ...all, [key]: { ...all[key], outcome, leftover: left } } });
    return;
  }
  const c = await client();
  const { week, day, slot } = parseKey(key);
  const { error } = await c.rpc("close_slot", { w: week, d: day, s: slot, result: outcome, remaining: left });
  if (error) throw error;
}

/* ---------- no-show marks (supabase-no-shows.sql) ---------- */
// Only day managers and the tracker admin can read them; the database returns nothing to anyone else.
// Not live-updated (realtime would leak undo events to members), so the portal reloads them when it needs them.

// key ("w<monday>|<day>|<slot>") → who marked it
export async function loadNoShows() {
  if (!serverMode) return localState().noShows || {};
  const c = await client();
  const data = await allRows(from => c.from("no_shows").select("week,day,slot,marked_by").order("week").order("day").order("slot").range(from, from + PAGE - 1));
  return Object.fromEntries(data.map(r => ["w" + r.week + "|" + r.day + "|" + r.slot, r.marked_by]));
}

// that day's manager marks an ended slot "Didn't turn up" (on = true) or undoes it; the database checks both
export async function markNoShow(key, on) {
  if (!serverMode) return; // local mode: the portal keeps marks in its own saved state
  const c = await client();
  const { week, day, slot } = parseKey(key);
  const { error } = await c.rpc(on ? "mark_no_show" : "unmark_no_show", { w: week, d: day, s: slot });
  if (error) throw error;
}

/* ---------- reviews (supabase-reviews.sql) ---------- */
// Only reviewers (GenSecs) can read or add them; the database checks. Not live-updated, for the same reason as no-shows.

// local mode has no reviewers list: the portal decides there
export async function isReviewer() {
  if (!serverMode) return false;
  const c = await client();
  const { data, error } = await c.rpc("is_reviewer");
  if (error) throw error;
  return data === true;
}

// newest first
export async function loadReviews() {
  if (!serverMode) return localState().reviews || [];
  const c = await client();
  return allRows(from => c.from("reviews").select("*").order("id", { ascending: false }).range(from, from + PAGE - 1));
}

// r = { kind, member or song_key, slot_keys, note, semester }; returns the saved row
export async function addReview(r, reviewer) {
  const row = { kind: r.kind, member: r.member || null, song_key: r.song_key || null, slot_keys: r.slot_keys || [],
    note: (r.note || "").trim().slice(0, 500) || null, semester: r.semester || null, reviewer };
  if (!serverMode) {
    const old = localState().reviews || [];
    const saved = { id: Math.max(0, ...old.map(x => x.id)) + 1, ...row, created_at: new Date().toISOString() };
    saveLocal({ reviews: [saved, ...old] });
    return saved;
  }
  const c = await client();
  const { data, error } = await c.from("reviews").insert(row).select("*").single();
  if (error) throw error;
  return data;
}

// your own review only
export async function undoReview(id) {
  if (!serverMode) return saveLocal({ reviews: (localState().reviews || []).filter(r => r.id !== id) });
  const c = await client();
  const { data, error } = await c.from("reviews").delete().eq("id", id).select("id");
  if (error) throw error;
  if (!data.length) throw new Error("Only the reviewer who saved this can undo it"); // the database skips rows that aren't yours without an error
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

// asks the server to create a Google Meet on the club calendar; returns the link.
// guests = member emails put on the Meet's guest list, so they join without being let in
export async function createMeet({ title, date, time, description, guests }) {
  if (!serverMode) throw new Error("Meet links need the server");
  const c = await client();
  const { data } = await c.auth.getSession();
  const res = await fetch(new URL("./api/create-event", window.location.href), {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + (data.session?.access_token || "") },
    body: JSON.stringify({ title, date, time, description, guests })
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(out.error || "Failed to create Meet link");
  return out.meet_link;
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

export async function deleteEvent(id, meetLink, date) {
  if (!serverMode) return;
  const c = await client();
  const { error } = await c.from("events").delete().eq("id", id);
  if (error) throw error;
  // also take the Meet off the club Google Calendar (and the guests' calendars)
  if (!meetLink) return;
  const { data } = await c.auth.getSession();
  await fetch(new URL("./api/create-event", window.location.href), {
    method: "DELETE",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + (data.session?.access_token || "") },
    body: JSON.stringify({ meet_link: meetLink, date })
  }).catch(() => {});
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

/* ---------- end-to-end encryption (supabase-chat-e2e.sql) ----------
   Each browser has an ECDH key pair; the private half is stored non-extractable in IndexedDB and never leaves it.
   Each band has one AES-256-GCM chat key, kept in the database only sealed (encrypted) for every device of every
   band member. Any band member who has the key seals it for bandmates' new devices when they open the portal.
   ponytail: nobody verifies whose public key is whose, so someone with the service-role key could slip in a fake
   device and be handed the key. Add key fingerprints people compare in person if that threat matters. */

const subtle = globalThis.crypto.subtle;
const EC = { name: "ECDH", namedCurve: "P-256" };
const b64 = u8 => { let s = ""; for (const x of u8) s += String.fromCharCode(x); return btoa(s); };
const unb64 = s => Uint8Array.from(atob(s), ch => ch.charCodeAt(0));

// ECDH shared secret → HKDF → AES key
async function sharedKey(priv, pubJwk, use) {
  const pub = await subtle.importKey("jwk", pubJwk, EC, false, []);
  const bits = await subtle.deriveBits({ name: "ECDH", public: pub }, priv, 256);
  const hk = await subtle.importKey("raw", bits, "HKDF", false, ["deriveKey"]);
  return subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: new TextEncoder().encode("mc-band-key") },
    hk, { name: "AES-GCM", length: 256 }, false, [use]);
}

// seal bytes for one device's public key, using a throwaway key pair on our side
export async function seal(pubJwk, bytes) {
  const eph = await subtle.generateKey(EC, true, ["deriveBits"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await subtle.encrypt({ name: "AES-GCM", iv }, await sharedKey(eph.privateKey, pubJwk, "encrypt"), bytes);
  return JSON.stringify({ e: await subtle.exportKey("jwk", eph.publicKey), iv: b64(iv), ct: b64(new Uint8Array(ct)) });
}

export async function unseal(priv, sealed) {
  const { e, iv, ct } = JSON.parse(sealed);
  return new Uint8Array(await subtle.decrypt({ name: "AES-GCM", iv: unb64(iv) }, await sharedKey(priv, e, "decrypt"), unb64(ct)));
}

const ENC = "e1:"; // marks an encrypted message body: e1:<iv>:<ciphertext>
export async function encryptText(raw, text) {
  const key = await subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  return ENC + b64(iv) + ":" + b64(new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(text))));
}
export async function decryptText(raw, body) {
  const [iv, ct] = body.slice(ENC.length).split(":");
  const key = await subtle.importKey("raw", raw, "AES-GCM", false, ["decrypt"]);
  return new TextDecoder().decode(await subtle.decrypt({ name: "AES-GCM", iv: unb64(iv) }, key, unb64(ct)));
}

// this browser's key pair for this member, made on first use
function idb(mode, fn) {
  return new Promise((ok, fail) => {
    const open = indexedDB.open("mc-e2e", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("keys");
    open.onerror = () => fail(open.error);
    open.onsuccess = () => {
      const req = fn(open.result.transaction("keys", mode).objectStore("keys"));
      req.onsuccess = () => ok(req.result);
      req.onerror = () => fail(req.error);
    };
  });
}
async function myDevice(member) {
  let d = await idb("readonly", s => s.get("dev:" + member));
  if (!d) {
    const kp = await subtle.generateKey(EC, false, ["deriveBits"]); // private half can't be exported, even by this page
    d = { id: crypto.randomUUID(), priv: kp.privateKey, pub: await subtle.exportKey("jwk", kp.publicKey) };
    await idb("readwrite", s => s.put(d, "dev:" + member));
  }
  return d;
}

const bandKeys = {};    // band id → raw chat key, in memory only (only to read messages sent while encryption was on)

// Unlocks the chat keys of my bands on this browser, starts a key for bands that have none,
// and seals the key for bandmates' devices that don't have it yet. Safe to call on every load.
export async function unlockBands(me, bands) {
  if (!serverMode || !bands.length) return;
  const c = await client();
  const probe = await c.from("band_keys").select("band_id,device_id,sealed").in("band_id", bands.map(b => b.id));
  if (probe.error) return; // supabase-chat-e2e.sql not run: nothing encrypted to read
  const dev = await myDevice(me);
  const reg = await c.from("member_keys").upsert({ device_id: dev.id, member_name: me, pub: dev.pub }, { onConflict: "device_id", ignoreDuplicates: true });
  if (reg.error) throw reg.error;
  const names = [...new Set(bands.flatMap(b => b.members))];
  const { data: devices, error } = await c.from("member_keys").select("device_id,member_name,pub").in("member_name", names);
  if (error) throw error;

  for (const b of bands) {
    const wraps = probe.data.filter(w => w.band_id === b.id);
    const mine = wraps.find(w => w.device_id === dev.id);
    if (mine) {
      try { bandKeys[b.id] = await unseal(dev.priv, mine.sealed); } catch (e) { continue; } // bad seal: wait for another
    } else if (!wraps.length) {
      const raw = crypto.getRandomValues(new Uint8Array(32));
      const won = await c.rpc("start_band_key", { b: b.id, dev: dev.id, sealed: await seal(dev.pub, raw) });
      if (won.error) throw won.error;
      if (!won.data) continue; // a bandmate started it a moment ago; their seal for us comes next time
      bandKeys[b.id] = raw;
    } else continue; // locked here until a bandmate opens the portal and seals the key for this browser

    const have = new Set(wraps.map(w => w.device_id).concat(dev.id));
    const rows = await Promise.all(devices
      .filter(d => b.members.includes(d.member_name) && !have.has(d.device_id))
      .map(async d => ({ band_id: b.id, device_id: d.device_id, sealed: await seal(d.pub, bandKeys[b.id]) })));
    if (rows.length) await c.from("band_keys").upsert(rows, { onConflict: "band_id,device_id", ignoreDuplicates: true });
  }
}

// Messages go through api/band-chat, which encrypts them before they reach the database (key kept in Vercel).
async function chatApi(query, body) {
  const c = await client();
  const { data: s } = await c.auth.getSession();
  const r = await fetch(new URL("./api/band-chat" + query, window.location.href), {
    method: body ? "POST" : "GET",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + (s.session?.access_token || "") },
    body: body && JSON.stringify(body)
  });
  const out = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(out.error || "Chat is unavailable right now.");
  return out;
}

export async function loadMessages(bandId) {
  const data = await chatApi("?band=" + bandId);
  const raw = bandKeys[bandId];
  return Promise.all(data.map(async m => {
    if (!m.body.startsWith(ENC)) return m;
    try { return { ...m, body: await decryptText(raw, m.body) }; } // from the short end-to-end period: only browsers held that key
    catch (e) { return { ...m, body: "This message was sent while end-to-end encryption was on. It can be read only on a device that holds the chat key." }; }
  }));
}

// your own message, removed for the whole band (the server checks it's yours)
export const deleteMessage = (bandId, id) => chatApi("", { band: bandId, remove: id });
// the whole chat and its messages, for everyone in the band
export const deleteBand = bandId => chatApi("", { band: bandId, removeChat: true });

// tagged = names @-tagged in the message; the server reads the message itself and checks they're in the band
export async function sendMessage(bandId, author, text, tagged) {
  const data = await chatApi("", { band: bandId, text });
  if (tagged && tagged.length) {
    const c = await client();
    const { data: s } = await c.auth.getSession();
    fetch(new URL("./api/band-call", window.location.href), {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + (s.session?.access_token || "") },
      body: JSON.stringify({ band: bandId, message: data.id, tagged })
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
// missed = the call ended unanswered: "Missed call from …" replaces the ringing notification
// to = one bandmate's name: ring only them (a one-to-one call)
export async function ringBand(bandId, missed, to) {
  const c = await client();
  const { data } = await c.auth.getSession();
  await fetch(new URL("./api/band-call", window.location.href), {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + (data.session?.access_token || "") },
    body: JSON.stringify({ band: bandId, ...(missed ? { missed: true } : {}), ...(to ? { to } : {}) }),
    keepalive: true // still goes out if the caller hangs up by closing the page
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
