import test from "node:test";
import assert from "node:assert/strict";
import { buildPrescriptionPlan } from "../server/prescription-plan.mjs";

const options = { startDate: "2026-10-25", timeZone: "Asia/Kolkata" };
const medication = (changes = {}) => ({
  candidateId: "00000000-0000-4000-8000-000000000001", name: "MED-PLAN-A",
  strength: "10 mg", dose: "1 tablet", frequency: "BID", instructions: "",
  times: ["08:00", "20:00"], durationDays: 5, color: "green", ...changes,
});

test("a complete scanned prescription produces an exact no-typing plan without mutating its source", () => {
  const source = [medication(), medication({ name: "MED-PLAN-B", frequency: "QD", times: ["21:00"], durationDays: 3 })];
  const before = structuredClone(source);
  const plan = buildPrescriptionPlan(source, options);
  assert.deepEqual(source, before);
  assert.equal(plan.ready, true);
  assert.equal(plan.requiresTimeAcceptance, false);
  assert.equal(plan.requiresNoEndDateAcceptance, false);
  assert.equal(plan.medicationCount, 2);
  assert.equal(plan.dailyDoseCount, 3);
  assert.equal(plan.totalDoseCount, 13);
  assert.equal(plan.missingFieldCount, 0);
  assert.equal(plan.medications[0].timeSource, "prescription");
  assert.equal(plan.medications[0].scheduleMode, "fixed");
  assert.deepEqual(plan.medications[0].times, ["08:00", "20:00"]);
});

test("a verified unwritten end date prepares reminders without inventing a course duration", () => {
  for (const durationDays of [null, 0]) {
    const source = [medication({ durationDays, durationStatus: "not_written", sourceText: "MED-PLAN-A 10 mg 1 tablet BID at 08:00 and 20:00" })];
    const before = structuredClone(source);
    const plan = buildPrescriptionPlan(source, options);
    const item = plan.medications[0];
    assert.deepEqual(source, before);
    assert.equal(plan.ready, true);
    assert.equal(plan.requiresNoEndDateAcceptance, true);
    assert.equal(plan.requiresTimeAcceptance, false);
    assert.equal(plan.reminderHorizonDays, 30);
    assert.equal(item.scheduleMode, "ongoing");
    assert.equal(item.durationDays, null);
    assert.equal(item.reminderHorizonDays, 30);
    assert.equal(plan.totalDoseCount, 60);
    assert.deepEqual(item.missingFields, []);
    assert.deepEqual(item.times, ["08:00", "20:00"]);
  }
});

test("undated daily prescriptions keep proposed reminder times separate from both absent source fields", () => {
  for (const frequency of ["QD", "once a day"]) {
    const source = medication({ durationDays: null, durationStatus: "not_written", frequency, times: [], sourceText: `MED-PLAN-A 10 mg 1 tablet ${frequency}` });
    const plan = buildPrescriptionPlan([source], options);
    assert.equal(plan.ready, true, frequency);
    assert.equal(plan.requiresNoEndDateAcceptance, true);
    assert.equal(plan.requiresTimeAcceptance, true);
    assert.equal(plan.totalDoseCount, 30);
    assert.equal(plan.medications[0].durationDays, null);
    assert.equal(plan.medications[0].timeSource, "suggested");
    assert.deepEqual(plan.medications[0].times, ["08:00"]);
    assert.deepEqual(source.times, []);
    assert.equal(source.durationDays, null);
  }
});

test("unclear, invalid and contradictory durations cannot become open-ended schedules", () => {
  for (const changes of [
    { durationDays: null }, { durationDays: null, durationStatus: "unclear" },
    { durationDays: 0, durationStatus: "unknown" },
    { durationDays: 5, durationStatus: "unclear" },
    { durationDays: 5, durationStatus: "not_written" },
    ...[-1, 91, 1.5, "5", undefined].map(durationDays => ({ durationDays, durationStatus: "not_written" })),
  ]) {
    const plan = buildPrescriptionPlan([medication({ sourceText: "MED-PLAN-A 10 mg 1 tablet BID", ...changes })], options);
    assert.equal(plan.ready, false, JSON.stringify(changes));
    assert.equal(plan.requiresNoEndDateAcceptance, false);
    assert.equal(plan.medications[0].scheduleMode, "fixed");
    assert.ok(plan.medications[0].missingFields.includes("durationDays"));
    assert.equal(plan.totalDoseCount, 0);
  }
});

test("no-end-date metadata cannot override missing, unreadable or conflicting duration evidence", () => {
  for (const sourceText of [
    undefined, "", "MED-PLAN-A 10 mg 1 tablet BID for 5 days",
    "MED-PLAN-A 10 mg 1 tablet BID for [unclear]",
    "MED-PLAN-A 10 mg 1 tablet BID until 2026-11-01",
    "MED-PLAN-A 10 mg 1 tablet BID for 3 months",
  ]) {
    const plan = buildPrescriptionPlan([
      medication({ durationDays: null, durationStatus: "not_written", sourceText }),
    ], options);
    assert.equal(plan.ready, false, String(sourceText));
    assert.equal(plan.requiresNoEndDateAcceptance, false);
    assert.ok(plan.medications[0].missingFields.includes("durationDays"));
    assert.equal(plan.totalDoseCount, 0);
  }
});

test("mixed prescriptions count fixed courses and a separate ongoing reminder horizon correctly", () => {
  const plan = buildPrescriptionPlan([
    medication(),
    medication({ name: "MED-PLAN-B", durationDays: null, durationStatus: "not_written", frequency: "QD", times: ["21:00"], sourceText: "MED-PLAN-B 10 mg 1 tablet QD at 21:00" }),
  ], options);
  assert.equal(plan.ready, true);
  assert.equal(plan.requiresNoEndDateAcceptance, true);
  assert.equal(plan.medications[0].scheduleMode, "fixed");
  assert.equal(plan.medications[0].durationDays, 5);
  assert.equal(plan.medications[1].scheduleMode, "ongoing");
  assert.equal(plan.medications[1].durationDays, null);
  assert.equal(plan.dailyDoseCount, 3);
  assert.equal(plan.totalDoseCount, 40);
});

test("ongoing reminder horizons validate daylight-saving transitions beyond the first day", () => {
  const plan = buildPrescriptionPlan([
    medication({ frequency: "QD", times: ["02:30"], durationDays: null, durationStatus: "not_written", sourceText: "MED-PLAN-A 10 mg 1 tablet QD at 02:30" }),
  ], { startDate: "2026-02-20", timeZone: "America/New_York" });
  assert.equal(plan.ready, false);
  assert.equal(plan.medications[0].durationDays, null);
  assert.match(plan.medications[0].blockedReasons[0], /does not exist.*clock changes/);
  assert.equal(plan.totalDoseCount, 0);
});

test("no-end-date reminders still reject conditional, non-daily and staged instructions", () => {
  for (const changes of [
    { frequency: "PRN" }, { frequency: "QOD" }, { instructions: "start tomorrow" },
    { instructions: "2 tablets followed by 1 tablet" }, { instructions: "take if pain" },
  ]) {
    const plan = buildPrescriptionPlan([
      medication({ durationDays: null, durationStatus: "not_written", sourceText: "MED-PLAN-A 10 mg 1 tablet BID at 08:00 and 20:00", ...changes }),
    ], options);
    assert.equal(plan.ready, false, JSON.stringify(changes));
    assert.ok(plan.medications[0].blockedReasons.length);
    assert.equal(plan.totalDoseCount, 0);
  }
});

test("clear daily frequencies get separate proposed reminder times requiring explicit acceptance", () => {
  for (const [frequency, expected] of [
    ["BID", ["08:00", "20:00"]], ["BD", ["08:00", "20:00"]],
    ["TDS", ["08:00", "14:00", "20:00"]], ["QD", ["08:00"]],
    ["QID", ["08:00", "12:00", "16:00", "20:00"]], ["HS", ["22:00"]],
    ["1-0-1", ["08:00", "20:00"]], ["1-1-0", ["08:00", "14:00"]],
    ["1/2-0-1/2", ["08:00", "20:00"]],
  ]) {
    const source = medication({ frequency, times: [] });
    const plan = buildPrescriptionPlan([source], options);
    assert.equal(plan.ready, true, frequency);
    assert.equal(plan.requiresTimeAcceptance, true, frequency);
    assert.equal(plan.medications[0].timeSource, "suggested");
    assert.deepEqual(plan.medications[0].times, expected);
    assert.deepEqual(source.times, [], "extraction never gains invented clock times");
  }
});

test("omitted or invalid medication fields stay incomplete instead of receiving typical values", () => {
  const plan = buildPrescriptionPlan([medication({ strength: "", dose: "", durationDays: null, times: [] })], options);
  const item = plan.medications[0];
  assert.equal(plan.ready, false);
  assert.equal(item.strength, ""); assert.equal(item.dose, ""); assert.equal(item.durationDays, 0);
  assert.deepEqual(item.missingFields, ["strength", "dose", "durationDays"]);
  assert.equal(plan.totalDoseCount, 0);
  for (const days of [0, 91, 1.5, "5"]) {
    assert.ok(buildPrescriptionPlan([medication({ durationDays: days })], options).medications[0].missingFields.includes("durationDays"));
  }
});

test("unreadable placeholders block automatic plans while their extracted values remain unchanged", () => {
  for (const field of ["name", "strength", "dose"]) {
    for (const value of ["?", "...", "unknown", "unclear", "N-A", "N/A", "not specified", "not read", "not provided"]) {
      const source = [medication({ [field]: value })];
      const before = structuredClone(source);
      const plan = buildPrescriptionPlan(source, options);
      assert.equal(plan.ready, false, `${field}: ${value}`);
      assert.ok(plan.medications[0].missingFields.includes(field));
      assert.equal(plan.medications[0][field], value);
      assert.deepEqual(source, before);
      assert.equal(plan.totalDoseCount, 0);
    }
  }
  assert.equal(buildPrescriptionPlan([medication({ name: "MED-A" })], options).ready, true);
});

test("as-needed, non-daily, eye-direction and variable-dose courses never become automatic daily plans", () => {
  for (const changes of [
    { frequency: "PRN" }, { frequency: "SOS" }, { frequency: "QOD" },
    { frequency: "weekly" }, { frequency: "OD", dose: "1 drop", instructions: "right eye" },
    { frequency: "1-0-2" }, { frequency: "BID", sourceText: "MED-PLAN-A 10 mg 1 tablet 1-0-2 BID for 5 days" },
    { frequency: "BID", scheduleSupported: false, scheduleWarnings: ["Source instructions are not a daily course."] },
  ]) {
    const plan = buildPrescriptionPlan([medication({ times: [], ...changes })], options);
    assert.equal(plan.ready, false, JSON.stringify(changes));
    assert.ok(plan.medications[0].blockedReasons.length);
    assert.equal(plan.medications[0].timeSource, "missing");
  }
  const od = buildPrescriptionPlan([medication({ frequency: "OD", times: [] })], options);
  assert.equal(od.ready, false);
  assert.equal(od.requiresTimeAcceptance, false);
  assert.deepEqual(od.medications[0].times, []);
});

test("hourly courses require explicit cyclic clock times, including the overnight interval", () => {
  const valid = buildPrescriptionPlan([medication({ frequency: "every 8 hours", times: ["00:00", "08:00", "16:00"] })], options);
  assert.equal(valid.ready, true);
  assert.equal(valid.requiresTimeAcceptance, false);
  for (const times of [[], ["08:00", "14:00", "20:00"]]) {
    const plan = buildPrescriptionPlan([medication({ frequency: "every 8 hours", times })], options);
    assert.equal(plan.ready, false);
    assert.ok(plan.medications[0].blockedReasons.length);
  }
});

test("invalid, duplicate or conflicting written times are never silently replaced with preferences", () => {
  for (const times of [["08:00", "08:00"], ["25:00"], ["08:00"]]) {
    const plan = buildPrescriptionPlan([medication({ times })], options);
    assert.equal(plan.ready, false);
    assert.equal(plan.requiresTimeAcceptance, false);
    assert.ok(plan.medications[0].blockedReasons.length);
  }
});

test("the patient's timezone is retained and nonexistent daylight-saving times block the course", () => {
  const plan = buildPrescriptionPlan([medication({ frequency: "QD", times: ["02:30"], durationDays: 3 })], { startDate: "2026-03-07", timeZone: "America/New_York" });
  assert.equal(plan.timeZone, "America/New_York");
  assert.equal(plan.ready, false);
  assert.match(plan.medications[0].blockedReasons[0], /does not exist.*clock changes/);
});

test("invalid plan boundaries fail closed and an empty scan is not a ready plan", () => {
  for (const input of [{ startDate: "2026-02-30", timeZone: "Asia/Kolkata" }, { startDate: options.startDate, timeZone: "Wrong/Zone" }, { startDate: options.startDate, timeZone: "" }])
    assert.throws(() => buildPrescriptionPlan([medication()], input), { status: 400 });
  assert.throws(() => buildPrescriptionPlan({}, options), { status: 400 });
  assert.throws(() => buildPrescriptionPlan(Array(16).fill(medication()), options), { status: 400 });
  assert.equal(buildPrescriptionPlan([], options).ready, false);
});

test("explicit start directives, staged doses and conditional instructions block automatic plans without inventing replacements", () => {
  for (const instructions of [
    "start tomorrow", "start on 2026-11-01", "start date: 2026-11-01", "begin on Monday", "from tomorrow",
    "taper over 5 days", "2 tablets for 3 days then 1 tablet",
    "2 tablets followed by 1 tablet", "reduce the dose after 3 days",
    "take if needed", "if required", "take if pain", "when needed",
  ]) {
    const source = [medication({ instructions })];
    const before = structuredClone(source);
    const plan = buildPrescriptionPlan(source, options);
    assert.equal(plan.ready, false, instructions);
    assert.ok(plan.medications[0].blockedReasons.length, instructions);
    assert.deepEqual(source, before);
    assert.equal(plan.medications[0].dose, "1 tablet");
    assert.equal(plan.medications[0].startDate, options.startDate);
    assert.equal(plan.totalDoseCount, 0);
  }
  for (const instructions of ["after food", "after food if possible", "with water"]) {
    assert.equal(buildPrescriptionPlan([medication({ instructions })], options).ready, true, instructions);
  }
});

test("global prescription directives block all automatic courses while an ordinary document date is not parsed as a dose pattern", () => {
  const source = [medication(), medication({ name: "MED-PLAN-B" })];
  const before = structuredClone(source);
  for (const prescriptionText of ["Start all medications tomorrow.", "Start on 2026-11-01.", "Taper the dose after 3 days.", "Take this medicine if pain."]) {
    const plan = buildPrescriptionPlan(source, { ...options, prescriptionText });
    assert.equal(plan.ready, false, prescriptionText);
    assert.ok(plan.medications.every(item => item.blockedReasons.length > 0));
    assert.deepEqual(source, before);
  }
  const ordinary = buildPrescriptionPlan(source, { ...options, prescriptionText: "Prescription date: 2026-10-25. Take after food." });
  assert.equal(ordinary.ready, true);
  assert.equal(ordinary.totalDoseCount, 20);
});

test("shared course instructions block only undated reminders without inferring a duration for them", () => {
  const source = [
    medication({ durationDays: null, durationStatus: "not_written", sourceText: "MED-PLAN-A 10 mg 1 tablet BID at 08:00 and 20:00" }),
    medication({ name: "MED-PLAN-B", sourceText: "MED-PLAN-B 10 mg 1 tablet BID for 5 days" }),
  ];
  const before = structuredClone(source);
  for (const prescriptionText of [
    "All medications for 7 days.", "Duration for all medicines: 5 days.",
    "Stop all medications on 2026-11-01.", "Both medicines until the follow-up appointment.",
    "All of the above drugs: course duration unclear.",
  ]) {
    const plan = buildPrescriptionPlan(source, { ...options, prescriptionText });
    assert.equal(plan.ready, false, prescriptionText);
    assert.equal(plan.medications[0].scheduleMode, "ongoing");
    assert.equal(plan.medications[0].durationDays, null);
    assert.match(plan.medications[0].blockedReasons.join(" "), /shared course or stop instruction/);
    assert.equal(plan.medications[1].ready, true, "an explicitly parsed fixed course remains eligible");
    assert.equal(plan.totalDoseCount, 10);
    assert.deepEqual(source, before);
  }
  const separate = buildPrescriptionPlan(source, {
    ...options,
    prescriptionText: "MED-PLAN-A 10 mg 1 tablet BID.\nMED-PLAN-B 10 mg 1 tablet BID for 5 days.\nTake all medications with food.",
  });
  assert.equal(separate.ready, true);
  assert.equal(separate.medications[0].durationDays, null);
  assert.equal(separate.medications[0].scheduleMode, "ongoing");
  assert.equal(separate.totalDoseCount, 70);
});
