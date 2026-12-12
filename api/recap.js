// MC Recap '26: serves a signed-in member their own slides from private/recap/<NN Name>/.
// The folder is bundled into this function (vercel.json includeFiles) and blocked from
// direct URLs (vercel.json redirect), so nobody can open someone else's recap.
//   GET /api/recap            -> { slides: ["01 Hello.png", ...] } (empty if no recap)
//   GET /api/recap?slide=NAME -> that PNG
// Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY — to check who the caller is

const fs = require("fs");
const path = require("path");
const { createClient } = require("@supabase/supabase-js");

const DIR = path.join(process.cwd(), "private", "recap");
// recap folders named differently from the roster
const ALIAS = {
  "Abhinav Madathil": "02 Abhinav M R", "Samuel": "11 Sam", "Yashaswini": "21 Yashishwini", "Dhiyaneshwar": "37 Dhiyan",
  "Sreevinayak": "09 Vinayak", "Nadendla Srinivas Dastagiri": "04 Srinivasa", "Sarita Balla": "33 Sari",
  "Vismth Sarangamath": "31 Vismith", "Abhinav Sasikumar Nair": "23 Abhinav CC"
};

// "Chivukula Vydik" -> "13 Vydik": every word of the folder name must be in the roster name;
// most words wins, so "Yash Veer X" gets "36 Yash Veer", not "27 Yash"
function folderFor(name, folders) {
  if (!name) return null;
  if (ALIAS[name] && folders.includes(ALIAS[name])) return ALIAS[name];
  const words = name.toLowerCase().split(/\s+/);
  const label = f => f.replace(/^\d+\s+/, "").toLowerCase().split(/\s+/);
  const hits = folders.filter(f => label(f).every(w => words.includes(w)));
  return hits.sort((a, b) => label(b).length - label(a).length)[0] || null;
}

const listDir = d => { try { return fs.readdirSync(d); } catch (e) { return []; } };

async function handler(req, res) {
  res.setHeader("Cache-Control", "private, no-store");
  if (req.method !== "GET") return res.status(405).json({ error: "GET only" });
  const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) return res.status(500).json({ error: "Not configured" });

  const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (!token) return res.status(401).json({ error: "Sign in first" });
  const sb = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
  const { data: auth } = await sb.auth.getUser(token);
  const email = auth?.user?.email;
  if (!email) return res.status(401).json({ error: "Sign in first" });
  const { data: member } = await sb.from("members").select("name").ilike("email", email).maybeSingle();
  if (!member) return res.status(403).json({ error: "Members only" });

  const folder = folderFor(member.name, listDir(DIR));
  const slides = folder ? listDir(path.join(DIR, folder)).filter(f => f.endsWith(".png")).sort() : [];
  const slide = String((req.query || {}).slide || "");
  if (!slide) return res.status(200).json({ slides });
  if (!slides.includes(slide)) return res.status(404).json({ error: "No such slide" }); // also stops ../ tricks
  res.setHeader("Content-Type", "image/png");
  return res.status(200).send(fs.readFileSync(path.join(DIR, folder, slide)));
}

module.exports = Object.assign(handler, { folderFor });
