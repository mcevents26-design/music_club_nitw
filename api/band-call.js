// Rings a band: phone notification "X is calling" to everyone else in the band chat.
// The call itself is peer-to-peer audio in the browser (WebRTC); this only rings.
//
// Env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, VAPID_* (see _push.js)

const { createClient } = require("@supabase/supabase-js");
const { pushTo } = require("./_push");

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

  const rung = await pushTo(sb, band.members.filter(n => n !== me.name), {
    title: me.name + " is calling",
    body: (song ? song.name : "Your band") + " · tap to join the voice call",
    url: "/portal?call=" + band.id,
    tag: "band-call-" + band.id
  });
  return res.status(200).json({ rung });
};
