// Band chat messages, encrypted at rest (see _chatkey.js). Only band members get through.
//   GET  ?band=ID          the band's last 500 messages, decrypted
//   POST { band, text }    saves a message as you; returns { id }
//   POST { band, remove }  deletes your own message with that id, for everyone
//   POST { band, removeChat: true }  deletes the whole chat and its messages, for the whole band
// Browsers can't write band_messages directly any more (supabase-chat-server-key.sql), so nothing lands there unencrypted.
//
// Env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, CHAT_KEY

const { createClient } = require("@supabase/supabase-js");
const { seal, open, isSealed } = require("./_chatkey");

const UNREADABLE = "This message could not be read.";

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", process.env.ALLOWED_ORIGIN || "");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "GET" && req.method !== "POST") return res.status(405).json({ error: "GET or POST only" });
  if (!process.env.SUPABASE_SERVICE_ROLE_KEY || !process.env.CHAT_KEY) return res.status(500).json({ error: "Chat is not configured" });

  const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (!token) return res.status(401).json({ error: "Sign in first" });
  const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
  const { data: auth } = await sb.auth.getUser(token);
  const email = auth?.user?.email;
  if (!email) return res.status(401).json({ error: "Sign in first" });
  // who you are, the band and (for GET) its messages, all at once; nothing is returned until membership is checked
  const bandId = Number(req.method === "GET" ? (req.query || {}).band : (req.body || {}).band);
  const [{ data: me }, { data: band }, msgs] = await Promise.all([
    sb.from("members").select("name").ilike("email", email).maybeSingle(),
    sb.from("bands").select("id,members").eq("id", bandId).maybeSingle(),
    req.method === "GET" ? sb.from("band_messages").select("id,author,body,created_at").eq("band_id", bandId).order("created_at").limit(500) : null
  ]);
  if (!me) return res.status(403).json({ error: "Members only" });
  if (!band || !(band.members || []).includes(me.name)) return res.status(403).json({ error: "Not your band" });

  if (req.method === "POST" && (req.body || {}).removeChat) {
    const { error } = await sb.from("bands").delete().eq("id", band.id); // messages go with it (on delete cascade)
    if (error) return res.status(500).json({ error: error.message });
    return res.status(200).json({ removed: band.id });
  }
  if (req.method === "POST" && (req.body || {}).remove != null) {
    // only your own message, only in this band
    const { data, error } = await sb.from("band_messages").delete()
      .eq("id", Number(req.body.remove)).eq("band_id", band.id).eq("author", me.name).select("id");
    if (error) return res.status(500).json({ error: error.message });
    if (!data.length) return res.status(403).json({ error: "You can delete only your own messages." });
    return res.status(200).json({ removed: data[0].id });
  }
  if (req.method === "POST") {
    const text = String((req.body || {}).text || "").trim();
    if (!text || text.length > 4000) return res.status(400).json({ error: "A message is 1 to 4000 characters." });
    const { data, error } = await sb.from("band_messages").insert({ band_id: band.id, author: me.name, body: seal(text) }).select("id").single();
    if (error) return res.status(500).json({ error: error.message });
    return res.status(200).json({ id: data.id });
  }

  const { data: rows, error } = msgs;
  if (error) return res.status(500).json({ error: error.message });
  // messages saved in plain text before encryption: encrypt them in place now.
  // "e1:" ones were encrypted in the browser earlier; only the browser can read those, so they pass through untouched.
  const plain = rows.filter(m => !isSealed(m.body) && !m.body.startsWith("e1:"));
  await Promise.all(plain.map(m => sb.from("band_messages").update({ body: seal(m.body) }).eq("id", m.id)));
  return res.status(200).json(rows.map(m => {
    try { return { ...m, body: open(m.body) }; } catch (e) { return { ...m, body: UNREADABLE }; }
  }));
};
