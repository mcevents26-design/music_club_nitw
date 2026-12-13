// Band chat encryption at rest (api/_chatkey.js)
const { test } = require("node:test");
const assert = require("node:assert/strict");
process.env.CHAT_KEY = require("node:crypto").randomBytes(32).toString("base64");
const { seal, open } = require("../api/_chatkey");

test("chat key: round trip, plain text passes through, tampering is caught", () => {
  const s = seal("capo on 3? @Bob");
  assert.ok(s.startsWith("s1:") && !s.includes("capo"));
  assert.equal(open(s), "capo on 3? @Bob");
  assert.equal(open("saved before encryption"), "saved before encryption");
  const p = s.split(":"); p[2] = (p[2][0] === "A" ? "B" : "A") + p[2].slice(1);
  assert.throws(() => open(p.join(":")));
});
