// Jam slot time rules (api/_slots.js), shared by the reminders, the morning digest and manager messages.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { DAYS, slotHour, slotStart, hourLabel } = require("../api/_slots");

test("slotHour covers every bookable slot, 9 AM to 1 AM in order", () => {
  const slots = ["9-10", "10-11", "11-12", "12-1", "1-2", "2-3", "3-4", "4-5", "5-6", "6-7", "7-8", "8-9", "9-10*", "10-11*", "11-12*", "12-1*"];
  assert.deepEqual(slots.map(slotHour), [9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24]);
});

test("slotStart gives the real moment, converting IST to UTC", () => {
  assert.equal(slotStart(20261130, "Monday", "6-7").toISOString(), "2026-11-30T12:30:00.000Z");
  assert.equal(slotStart(20261130, "Wednesday", "9-10").toISOString(), "2026-12-02T03:30:00.000Z");
});

test("slotStart: the midnight slot falls on the next day, across a year end too", () => {
  assert.equal(slotStart(20261130, "Sunday", "12-1*").toISOString(), "2026-12-06T18:30:00.000Z"); // Monday 00:00 IST
  assert.equal(slotStart(20261228, "Thursday", "12-1*").toISOString(), "2026-12-31T18:30:00.000Z"); // 1 Jan 00:00 IST
});

test("slotStart: an unknown day is an invalid date, not a wrong one", () => {
  assert.ok(Number.isNaN(slotStart(20261130, "Someday", "6-7").getTime()));
});

test("DAYS runs Monday to Sunday; hourLabel handles noon and midnight", () => {
  assert.equal(DAYS[0], "Monday");
  assert.equal(DAYS[6], "Sunday");
  assert.deepEqual([9, 12, 18, 24, 25].map(hourLabel), ["9 AM", "12 PM", "6 PM", "12 AM", "1 AM"]);
});
