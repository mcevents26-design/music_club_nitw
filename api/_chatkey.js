// Band chat messages are stored encrypted (AES-256-GCM) with CHAT_KEY, which lives only in Vercel, never in Supabase:
// a database leak (dump, backup, service-role key) shows only "s1:..." text.
// CHAT_KEY: 32 random bytes, base64. Make one with: node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
// Lose or change it and every stored message becomes unreadable, so keep a copy somewhere safe.

const crypto = require("crypto");

const PREFIX = "s1:"; // s1:<iv>:<ciphertext>:<tag>, all base64

function key() {
  const k = Buffer.from(process.env.CHAT_KEY || "", "base64");
  if (k.length !== 32) throw new Error("CHAT_KEY must be 32 bytes, base64");
  return k;
}

function seal(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key(), iv);
  const ct = Buffer.concat([c.update(String(text), "utf8"), c.final()]);
  return PREFIX + [iv, ct, c.getAuthTag()].map(b => b.toString("base64")).join(":");
}

// plain text (saved before this) comes back as it is; anything tampered with throws
function open(body) {
  if (!body.startsWith(PREFIX)) return body;
  const [iv, ct, tag] = body.slice(PREFIX.length).split(":").map(s => Buffer.from(s, "base64"));
  const d = crypto.createDecipheriv("aes-256-gcm", key(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]).toString("utf8");
}

const isSealed = body => body.startsWith(PREFIX);

module.exports = { seal, open, isSealed };
