// Unit tests for the serverless functions in api/. No network: every test stops
// before Supabase / SMTP / Google would be contacted.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

// a clean env, as CI has: some modules read env at load time
for (const k of ["SMTP_USER", "SMTP_PASS", "MAIL_FROM", "SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY",
  "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_REFRESH_TOKEN", "CRON_SECRET", "VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY"]) delete process.env[k];
process.env.OTP_SECRET = "test-secret";
process.env.ALLOWED_ORIGIN = "https://example.test";

const verifyOtp = require("../api/verify-otp");
const sendOtp = require("../api/send-otp");
const createEvent = require("../api/create-event");
const slotMessage = require("../api/slot-message");
const todaysSlots = require("../api/todays-slots");
const notifyEvents = require("../api/notify-events");
const notifyNewEvent = require("../api/notify-new-event");
const { pushTo } = require("../api/_push");

// minimal Vercel-style req/res
async function call(handler, { method = "POST", body = {}, headers = {} } = {}) {
  const res = {
    statusCode: 200, headers: {}, body: undefined,
    setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
    end() { return this; },
  };
  await handler({ method, body, headers }, res);
  return res;
}

const EMAIL = "someone@student.nitw.ac.in";
const tokenFor = (email, otp, expires) =>
  `${expires}.${crypto.createHmac("sha256", process.env.OTP_SECRET).update(`${email}:${otp}:${expires}`).digest("hex")}`;

describe("verify-otp", () => {
  test("CORS preflight returns 200 with the allowed origin", async () => {
    const r = await call(verifyOtp, { method: "OPTIONS" });
    assert.equal(r.statusCode, 200);
    assert.equal(r.headers["Access-Control-Allow-Origin"], "https://example.test");
  });

  test("rejects non-POST", async () => {
    assert.equal((await call(verifyOtp, { method: "GET" })).statusCode, 405);
  });

  test("accepts a correctly signed, unexpired OTP", async () => {
    const token = tokenFor(EMAIL, "123456", Date.now() + 60_000);
    const r = await call(verifyOtp, { body: { email: EMAIL, otp: "123456", token } });
    assert.equal(r.statusCode, 200);
    assert.deepEqual(r.body, { verified: true });
  });

  test("email is matched case-insensitively", async () => {
    const token = tokenFor(EMAIL, "123456", Date.now() + 60_000);
    const r = await call(verifyOtp, { body: { email: "  SomeOne@Student.NITW.ac.in ", otp: "123456", token } });
    assert.equal(r.statusCode, 200);
  });

  test("rejects the wrong OTP", async () => {
    const token = tokenFor(EMAIL, "123456", Date.now() + 60_000);
    const r = await call(verifyOtp, { body: { email: EMAIL, otp: "654321", token } });
    assert.equal(r.statusCode, 400);
    assert.equal(r.body.error, "Invalid OTP");
  });

  test("rejects a token issued for another email", async () => {
    const token = tokenFor("other@student.nitw.ac.in", "123456", Date.now() + 60_000);
    const r = await call(verifyOtp, { body: { email: EMAIL, otp: "123456", token } });
    assert.equal(r.statusCode, 400);
  });

  test("rejects an expired token", async () => {
    const token = tokenFor(EMAIL, "123456", Date.now() - 1);
    const r = await call(verifyOtp, { body: { email: EMAIL, otp: "123456", token } });
    assert.equal(r.statusCode, 400);
    assert.match(r.body.error, /expired/);
  });

  test("rejects a tampered expiry (extending the deadline breaks the signature)", async () => {
    const [, hmac] = tokenFor(EMAIL, "123456", Date.now() - 1).split(".");
    const r = await call(verifyOtp, { body: { email: EMAIL, otp: "123456", token: `${Date.now() + 60_000}.${hmac}` } });
    assert.equal(r.statusCode, 400);
  });

  for (const [name, body] of [
    ["outside email", { email: "a@gmail.com", otp: "123456", token: "1.ab" }],
    ["5-digit otp", { email: EMAIL, otp: "12345", token: "1.ab" }],
    ["missing token", { email: EMAIL, otp: "123456" }],
    ["malformed token", { email: EMAIL, otp: "123456", token: "garbage" }],
    ["non-hex hmac", { email: EMAIL, otp: "123456", token: `${Date.now() + 60_000}.${"z".repeat(64)}` }],
  ]) {
    test(`rejects ${name}`, async () => {
      assert.equal((await call(verifyOtp, { body })).statusCode, 400);
    });
  }
});

describe("send-otp", () => {
  test("rejects non-POST", async () => {
    assert.equal((await call(sendOtp, { method: "GET" })).statusCode, 405);
  });

  test("only institute emails may request an OTP", async () => {
    for (const email of ["a@gmail.com", "a@nitw.ac.in", "a@student.nitw.ac.in.evil.com", "", "@student.nitw.ac.in"]) {
      const r = await call(sendOtp, { body: { email } });
      assert.equal(r.statusCode, 400, email);
    }
  });

  test("reports missing SMTP config instead of crashing", async () => {
    const r = await call(sendOtp, { body: { email: EMAIL } });
    assert.equal(r.statusCode, 500);
    assert.match(r.body.error, /SMTP_USER/);
  });
});

describe("create-event", () => {
  test("validDate accepts real dates and rejects impossible ones", () => {
    assert.equal(createEvent.validDate("2026-12-02"), true);
    assert.equal(createEvent.validDate("2028-02-29"), true);   // leap year
    assert.equal(createEvent.validDate("2026-02-29"), false);  // not a leap year
    assert.equal(createEvent.validDate("2026-13-01"), false);
    assert.equal(createEvent.validDate("2026-04-31"), false);
    assert.equal(createEvent.validDate("2026-1-1"), false);
    assert.equal(createEvent.validDate("not a date"), false);
  });

  test("addOneHour rolls over days and years", () => {
    assert.equal(createEvent.addOneHour("2026-12-02", "18:30"), "2026-12-02T19:30:00");
    assert.equal(createEvent.addOneHour("2026-12-31", "23:15"), "2027-01-01T00:15:00");
  });

  test("refuses when Google is not configured", async () => {
    assert.equal((await call(createEvent)).statusCode, 500);
  });

  test("requires a signed-in caller", async () => {
    Object.assign(process.env, { GOOGLE_CLIENT_ID: "x", GOOGLE_CLIENT_SECRET: "x", GOOGLE_REFRESH_TOKEN: "x", SUPABASE_SERVICE_ROLE_KEY: "x" });
    try {
      assert.equal((await call(createEvent)).statusCode, 401);
      // deleting a Meet needs a signed-in member too
      assert.equal((await call(createEvent, { method: "DELETE" })).statusCode, 401);
    } finally {
      for (const k of ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_REFRESH_TOKEN", "SUPABASE_SERVICE_ROLE_KEY"]) delete process.env[k];
    }
  });

  test("rejects non-POST", async () => {
    assert.equal((await call(createEvent, { method: "GET" })).statusCode, 405);
  });

  test("Meet guest list: creator + picked club members only, so they join without being let in", () => {
    const roster = [{ email: "Alice@student.nitw.ac.in" }, { email: "bob@student.nitw.ac.in" }, { email: null }];
    assert.deepEqual(
      createEvent.guestList("alice@student.nitw.ac.in", ["BOB@student.nitw.ac.in ", "stranger@gmail.com", "bob@student.nitw.ac.in"], roster),
      ["alice@student.nitw.ac.in", "bob@student.nitw.ac.in"]
    );
    assert.deepEqual(createEvent.guestList("alice@student.nitw.ac.in", "not-a-list", roster), ["alice@student.nitw.ac.in"]);
  });
});

describe("slot-message", () => {
  test("slotWhen maps slot codes to IST times (week = Monday as YYYYMMDD)", () => {
    assert.equal(slotMessage.slotWhen(20261130, "Monday", "6-7"), "Monday 30 November · 6 PM–7 PM");
    assert.equal(slotMessage.slotWhen(20261130, "Wednesday", "9-10*"), "Wednesday 2 December · 9 PM–10 PM");
    assert.equal(slotMessage.slotWhen(20261130, "Sunday", "10-11"), "Sunday 6 December · 10 AM–11 AM");
  });

  test("emailHtml escapes member-supplied text", () => {
    const html = slotMessage.emailHtml({ manager: "M", day: "Monday", song: "<script>x</script>", when: "w", who: 'a"b', message: "<img src=x onerror=alert(1)>" });
    assert.ok(!html.includes("<script>x"));
    assert.ok(!html.includes("<img src=x"));
    assert.ok(html.includes("&lt;script&gt;"));
    assert.ok(html.includes("a&quot;b"));
  });

  test("refuses when email is not configured", async () => {
    assert.equal((await call(slotMessage)).statusCode, 500);
  });

  test("requires a signed-in caller", async () => {
    Object.assign(process.env, { SUPABASE_SERVICE_ROLE_KEY: "x", SMTP_USER: "x", SMTP_PASS: "x" });
    try {
      assert.equal((await call(slotMessage)).statusCode, 401);
    } finally {
      for (const k of ["SUPABASE_SERVICE_ROLE_KEY", "SMTP_USER", "SMTP_PASS"]) delete process.env[k];
    }
  });
});

describe("todays-slots (cron)", () => {
  test("slotHour: evening slots, starred late slots, morning slots", () => {
    assert.equal(todaysSlots.slotHour("6-7"), 18);
    assert.equal(todaysSlots.slotHour("8-9"), 20);
    assert.equal(todaysSlots.slotHour("9-10*"), 21);
    assert.equal(todaysSlots.slotHour("12-1*"), 24);
    assert.equal(todaysSlots.slotHour("9-10"), 9);
    assert.equal(todaysSlots.slotHour("11-12"), 11);
  });

  test("refuses to run without CRON_SECRET configured (prevents spam re-triggers)", async () => {
    assert.equal((await call(todaysSlots, { method: "GET" })).statusCode, 401);
  });

  test("refuses a wrong bearer token", async () => {
    process.env.CRON_SECRET = "right";
    try {
      const r = await call(todaysSlots, { method: "GET", headers: { authorization: "Bearer wrong" } });
      assert.equal(r.statusCode, 401);
    } finally { delete process.env.CRON_SECRET; }
  });
});

describe("notify endpoints", () => {
  test("notify-events refuses without the service role key", async () => {
    assert.equal((await call(notifyEvents, { method: "GET" })).statusCode, 500);
  });

  test("notify-new-event is POST only", async () => {
    assert.equal((await call(notifyNewEvent, { method: "GET" })).statusCode, 405);
  });

  test("notify-new-event refuses without email config", async () => {
    assert.equal((await call(notifyNewEvent, { body: { title: "t", event_date: "2026-12-02" } })).statusCode, 500);
  });
});

describe("_push", () => {
  test("is a silent no-op without VAPID keys (email must still go out)", async () => {
    assert.equal(await pushTo(null, ["Someone"], { title: "t" }), 0);
  });
});

describe("recap", () => {
  const recap = require("../api/recap");
  const folders = ["02 Abhinav M R", "13 Vydik", "23 Abhinav CC", "27 Yash", "36 Yash Veer", "50 Sarah"];
  test("roster names map to their own recap folder", () => {
    assert.equal(recap.folderFor("Chivukula Vydik", folders), "13 Vydik");
    assert.equal(recap.folderFor("Abhinav Madathil", folders), "02 Abhinav M R");
    assert.equal(recap.folderFor("Yash Veer Singh", folders), "36 Yash Veer");
    assert.equal(recap.folderFor("Yash Kumar", folders), "27 Yash");
    assert.equal(recap.folderFor("Sarah Banerjee", folders), "50 Sarah");
    assert.equal(recap.folderFor("Nobody Here", folders), null);
    assert.equal(recap.folderFor("Sreevinayak", ["09 Vinayak"]), "09 Vinayak");
  });
  test("refuses without a sign-in", async () => {
    process.env.SUPABASE_URL = "https://x.test"; process.env.SUPABASE_SERVICE_ROLE_KEY = "k";
    const res = await call(recap, { method: "GET" });
    delete process.env.SUPABASE_URL; delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    assert.equal(res.statusCode, 401);
  });
});

describe("notify-events dayLabel", () => {
  test("same IST day is today, next day is tomorrow, across the UTC midnight gap", () => {
    // 2026-12-20 01:00 IST = 2026-12-19 19:30 UTC
    const now = new Date("2026-12-19T19:30:00Z");
    assert.equal(notifyEvents.dayLabel("2026-12-20", now), "today");
    assert.equal(notifyEvents.dayLabel("2026-12-21", now), "tomorrow");
  });
});
