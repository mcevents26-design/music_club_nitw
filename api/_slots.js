// Jam slot times: the one place that turns a booking's week, day and slot code into a real time.
// Underscore prefix: Vercel doesn't expose this file as an endpoint.

const DAY_IDX = { Monday: 0, Tuesday: 1, Wednesday: 2, Thursday: 3, Friday: 4, Saturday: 5, Sunday: 6 };
const DAYS = Object.keys(DAY_IDX);
const IST_OFFSET_MS = 330 * 60000; // IST is UTC+5:30, the server runs in UTC

// Start hour in IST: "9-10" → 9, "6-7" → 18, "9-10*" → 21, "12-1*" → 24 (midnight, so the next calendar day).
// Below 9 means evening; a star means late night.
function slotHour(slot) {
  const h = parseInt(slot, 10);
  return slot.endsWith("*") || h < 9 ? h + 12 : h;
}

// The moment a slot starts. week is that week's Monday as YYYYMMDD. An unknown day gives an Invalid Date.
function slotStart(week, day, slot) {
  const w = String(week);
  return new Date(Date.UTC(+w.slice(0, 4), +w.slice(4, 6) - 1, +w.slice(6, 8) + DAY_IDX[day], slotHour(slot)) - IST_OFFSET_MS);
}

// 18 → "6 PM", 24 → "12 AM"
const hourLabel = h => `${h % 12 || 12} ${h % 24 < 12 ? "AM" : "PM"}`;

module.exports = { DAYS, slotHour, slotStart, hourLabel };
