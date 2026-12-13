// Band chat phone notifications:
//   { band, to }       rings just that one bandmate (same rules otherwise)
//   { band }           rings the band: "X is calling" to everyone else, repeated every 5s for ~30s until someone joins
//                      or the caller hangs up (the call itself is WebRTC in the browser)
//   { band, missed }   "Missed call from X", sent by the caller's page when nobody picked up
//   { band, message }  "X tagged you": read from the saved message, so only names really @-tagged in it get one
//
// Env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, VAPID_* (see _push.js)

const { createClient } = require("@supabase/supabase-js");
const { pushTo } = require("./_push");
const { open } = require("./_chatkey");

// band members @-tagged in the text. Each @ takes the longest name that follows it,
// so "@Abhinav S N" tags Abhinav S N, not also an "Abhinav". Same rule as mentionParts() in the portal.
function taggedIn(body, members) {
  const text = String(body), byLen = [...(members || [])].sort((a, b) => b.length - a.length), out = new Set();
  for (let i = text.indexOf("@"); i >= 0; i = text.indexOf("@", i + 1)) {
    // an @ inside a word (an email address) isn't a tag
    const n = i > 0 && /\w/.test(text[i - 1]) ? null : byLen.find(m => text.startsWith(m, i + 1));
    if (n) out.add(n);
  }
  return [...out];
}

// a call is picked up when someone else joins it, and over when the caller hangs up (message kinds from voice.js).
// room: "" for a band call, pairRoom() in voice.js for a one-to-one call, so another call on the band doesn't count
const callSettled = (m, caller, room = "") => !!m && (m.room || "") === room &&
  ((m.kind === "join" && m.from !== caller) || (m.kind === "leave" && m.from === caller));
const pairRoom = (a, b) => "p:" + [a, b].sort().join("|"); // same as voice.js

// listen on the band's call channel (service role) so the repeats stop once the call is settled.
// If we can't listen, report settled: better one notification than ringing on after it's answered.
function watchCall(sb, bandId, caller, room) {
  return new Promise(done => {
    let settled = false;
    const resolve = w => { settled = true; done(w); };
    const w = { done: false, close: () => {} };
    try {
      const ch = sb.channel("band-call:" + bandId, { config: { private: true } })
        .on("broadcast", { event: "sig" }, ({ payload }) => { if (callSettled(payload, caller, room)) w.done = true; })
        .subscribe(status => {
          if (status === "SUBSCRIBED") resolve(w);
          else if (status !== "CLOSED") { w.done = true; resolve(w); }
        });
      w.close = () => sb.removeChannel(ch);
    } catch (e) { w.done = true; resolve(w); }
    // never connected in 5s: give up on repeats (only if it hasn't connected already)
    setTimeout(() => { if (!settled) { w.done = true; resolve(w); } }, 5000).unref?.();
  });
}

const REPEATS = 5, GAP_MS = 5000; // first ping + 5 more, 5s apart: rings for about 30s

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", process.env.ALLOWED_ORIGIN || "");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  if (!process.env.SUPABASE_SERVICE_ROLE_KEY) return res.status(500).json({ error: "Missing service role key" });

  const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (!token) return res.status(401).json({ error: "Sign in first" });
  const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
  const { data: auth } = await sb.auth.getUser(token);
  const email = auth?.user?.email;
  if (!email) return res.status(401).json({ error: "Sign in first" });
  const { data: me } = await sb.from("members").select("name").ilike("email", email).maybeSingle();
  if (!me) return res.status(403).json({ error: "Members only" });

  // only someone in the band can ring the band
  const bandId = Number((req.body || {}).band);
  const { data: band } = await sb.from("bands").select("id,song_id,members").eq("id", bandId).maybeSingle();
  if (!band || !(band.members || []).includes(me.name)) return res.status(403).json({ error: "Not your band" });
  const { data: song } = await sb.from("songs").select("name").eq("id", band.song_id).maybeSingle();
  const songName = song ? song.name : "your band";

  if ((req.body || {}).message) {
    const { data: msg } = await sb.from("band_messages").select("id,band_id,author,body,created_at").eq("id", Number(req.body.message)).maybeSingle();
    // your own fresh message in this band only: no replaying old ones to spam people
    if (!msg || msg.band_id !== band.id || msg.author !== me.name || Date.now() - new Date(msg.created_at).getTime() > 5 * 60000)
      return res.status(403).json({ error: "Not your message" });
    // an encrypted message (e1:…) can't be read here: the sender's browser says who it tagged, and the
    // notification doesn't quote it. They can only ping their own bandmates, same as tagging them would.
    const sealed = msg.body.startsWith("e1:");
    if (!sealed) msg.body = open(msg.body); // encrypted at rest with CHAT_KEY (_chatkey.js)
    const named = sealed ? [].concat(req.body.tagged || []).map(String) : taggedIn(msg.body, band.members);
    const tagged = [...new Set(named)].filter(n => n !== me.name && band.members.includes(n));
    const sent = await pushTo(sb, tagged, {
      title: me.name + " tagged you · " + songName,
      body: sealed ? "Open the chat to read the message." : msg.body.length > 120 ? msg.body.slice(0, 117) + "…" : msg.body,
      url: "/portal?chat=" + band.id,
      tag: "band-tag-" + msg.id
    });
    return res.status(200).json({ tagged, sent });
  }

  // a one-to-one call rings only that bandmate
  const to = (req.body || {}).to;
  if (to != null && (to === me.name || !band.members.includes(to))) return res.status(400).json({ error: "Not in your band" });
  const others = to != null ? [to] : band.members.filter(n => n !== me.name);
  const room = to != null ? pairRoom(me.name, to) : "";
  if ((req.body || {}).missed) {
    // same tag as the ringing one, so it replaces "… is calling" on the phone
    const sent = await pushTo(sb, others, {
      title: "Missed call from " + me.name, body: songName + " · voice call", missed: true,
      url: "/portal?chat=" + band.id, tag: "band-call-" + band.id, ttl: 3600
    });
    return res.status(200).json({ sent });
  }
  const ringing = {
    title: me.name + (to != null ? " is calling you" : " is calling"),
    body: songName + " · tap to join the voice call",
    url: "/portal?call=" + band.id + (to != null ? "&from=" + encodeURIComponent(me.name) : ""),
    tag: "band-call-" + band.id,
    ttl: 60, urgency: "high" // a call is over in a minute: deliver now or not at all
  };
  const rung = await pushTo(sb, others, ringing);
  // a web page can't ring a closed phone non-stop, so re-send the same notification (renotify in sw.js makes it sound again)
  // ponytail: the function stays open ~30s per call; fine at club size
  let repeats = 0;
  if (rung) {
    const w = await watchCall(sb, band.id, me.name, room);
    for (let i = 0; i < REPEATS && !w.done; i++) {
      await new Promise(r => setTimeout(r, GAP_MS));
      if (!w.done) { await pushTo(sb, others, ringing); repeats++; }
    }
    w.close();
  }
  return res.status(200).json({ rung, repeats });
};

Object.assign(module.exports, { taggedIn, callSettled, pairRoom });
