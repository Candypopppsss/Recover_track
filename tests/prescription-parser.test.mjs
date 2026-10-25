import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { parsePrescription, analyzePrescription, getDailyScheduleWarnings } from "../server/prescription-parser.mjs";

test("new parser retains every established printed-card result", async () => {
  const fixtures = JSON.parse(await readFile(new URL("./fixtures/intelligence-parity.json", import.meta.url), "utf8"));
  for (const fixture of fixtures.parser) assert.deepEqual(parsePrescription(fixture.text), fixture.expected, fixture.text);
});

test("common frequency abbreviations retain their literal spelling without invented times", () => {
  for (const frequency of ["QD", "QOD", "OD", "BD", "BID", "TID", "TDS", "QID", "QDS", "HS", "QHS", "SOS", "PRN"]) {
    const [med] = parsePrescription(`Tab. MED-A 100mg - 1 tab ${frequency} x30d`);
    assert.equal(med.name, "MED-A");
    assert.equal(med.dose, "1 tab");
    assert.equal(med.frequency, frequency);
    assert.equal(med.durationDays, 30);
    assert.deepEqual(med.times, []);
  }
});

test("explicit 12-hour and 24-hour times normalize to unique local clock times", () => {
  const [med] = parsePrescription("MED-A 5 mg 1 tablet 8 am, 8:30 pm | 08:00 x 2 weeks");
  assert.deepEqual(med.times, ["08:00", "20:30"]);
  assert.equal(med.durationDays, 14);
  assert.deepEqual(parsePrescription("MED-A 5 mg 1 tablet 12 am, 12 pm x 5d")[0].times, ["00:00", "12:00"]);
});

test("fractional tablet doses and explicit combination strengths are preserved", () => {
  const [med] = parsePrescription("Tab MED-A 500 mg + 125 mg | 1/2 tablet BID x 1wk");
  assert.equal(med.strength, "500 mg + 125 mg");
  assert.equal(med.dose, "1/2 tablet");
  assert.equal(med.durationDays, 7);
  assert.equal(parsePrescription("MED-B 10 mg ½ tablet HS 3d")[0].dose, "½ tablet");
  assert.equal(parsePrescription("MED-C 500/125 mg 1 tab BD x5d")[0].strength, "500/125 mg");
  assert.equal(parsePrescription("Syrup MED-D 5mg/ml 1 tsp BD x5d")[0].strength, "5mg/ml");
  assert.equal(parsePrescription("MED-E 10mg 1 1/2 tablets QD x5d")[0].dose, "1 1/2 tablets");
  assert.equal(parsePrescription("Syrup MED-F 5mg / 5ml 10ml BID x5d")[0].dose, "10ml");
});

test("medication details on subsequent lines stay together and headers stay excluded", () => {
  const text = "MEDICAL CENTRE\nDoctor: Example\nPatient: Fictional\nTab. MED-A\n10 mg\n1 tablet\nBID\nx 30 days\nCap. MED-B 5mg\n2 capsules HS x7d\nSignature: Example";
  const meds = parsePrescription(text);
  assert.equal(meds.length, 2);
  assert.equal(meds[0].name, "MED-A");
  assert.equal(meds[0].strength, "10 mg");
  assert.equal(meds[0].frequency, "BID");
  assert.equal(meds[0].durationDays, 30);
  assert.equal(meds[1].name, "MED-B");
  assert.equal(meds[1].dose, "2 capsules");
});

test("explicit medicine marker keeps an incomplete candidate instead of guessing fields", () => {
  const [med] = parsePrescription("Tab. MED-A 1 tab BID");
  assert.equal(med.name, "MED-A");
  assert.equal(med.strength, "");
  assert.equal(med.dose, "1 tab");
  assert.equal(med.durationDays, null);
  assert.deepEqual(med.times, []);
  assert.deepEqual(parsePrescription("Beteloc 100.y - 1 4b BD"), []);
});

test("dose patterns are reported as source instructions without invented clock times or tablet units", () => {
  const [med] = analyzePrescription("Tab. MED-A 10mg 1-0-1 x30d");
  assert.equal(med.frequency, "1-0-1");
  assert.equal(med.dose, "");
  assert.deepEqual(med.times, []);
  assert.deepEqual(med.scheduleHints.dosePattern, [1, 0, 1]);
  assert.equal(med.scheduleHints.dosesPerDay, 2);
  assert.equal(med.readyForConfirmation, false);
});

test("as-needed, non-daily, variable-dose and inconsistent instructions are not marked ready", () => {
  for (const text of [
    "MED-A 5mg 1 tab QD PRN 08:00 x5d",
    "MED-A 5mg 1 tab QOD 08:00 x5d",
    "MED-A 5mg 1 tab every 48 hours 08:00 x5d",
    "MED-A 5mg 1 tab BID 08:00 x5d",
    "MED-A 5mg 1 tab 1-0-2 08:00 20:00 x5d",
  ]) {
    const [med] = analyzePrescription(text);
    assert.equal(med.readyForConfirmation, false, text);
    assert.ok(med.warnings.length, text);
  }
});

test("a fully explicit daily prescription can be ready for human confirmation", () => {
  const [med] = analyzePrescription("MED-A 10mg 1 tab BID 08:00 20:00 x5d");
  assert.deepEqual(med.missingFields, []);
  assert.deepEqual(med.warnings, []);
  assert.equal(med.readyForConfirmation, true);
  assert.equal(med.reviewRequired, true);
  assert.match(med.sourceText, /MED-A/);
});

test("built-in analysis distinguishes clean undated instructions from unread or unsupported durations", () => {
  const [undated] = analyzePrescription("MED-A 10mg 1 tab BID");
  assert.equal(undated.durationDays, null);
  assert.equal(undated.durationStatus, "not_written");
  assert.equal(undated.reviewRequired, true);
  for (const directive of ["for seven days", "for [unclear] days", "for 180 days", "until next review", "duration: unreadable"])
    for (const separator of [" ", "\n"]) {
      const [med] = analyzePrescription(`MED-A 10mg 1 tab BID${separator}${directive}`);
      assert.equal(med.durationStatus, "unclear", `${separator === " " ? "single line" : "wrapped"}: ${directive}`);
    }
  assert.equal(analyzePrescription("MED-A 10mg 1 tab BID for 5 days")[0].durationStatus, "written");
});

test("fixed daily schedule guard rejects as-needed, non-daily and variable dose instructions", () => {
  for (const frequency of ["PRN", "SOS", "QOD", "weekly", "twice weekly", "monthly", "every 7 days", "1-0-2", "every 5 hours", "every 48 hours"]) {
    assert.ok(getDailyScheduleWarnings({ frequency, dose: "1 tablet", times: ["08:00", "20:00"] }).length, frequency);
  }
  assert.ok(getDailyScheduleWarnings({ frequency: "OD", dose: "1 drop", times: ["08:00"] }).length);
  const [eye] = analyzePrescription("MED-A 5mg 1 drop OD 08:00 x5d");
  assert.equal(eye.scheduleHints.dosesPerDay, null);
  assert.equal(eye.readyForConfirmation, false);
  assert.equal(analyzePrescription("MED-A 5mg 1 tab monthly 08:00 x30d")[0].readyForConfirmation, false);
});

test("every-N-hour courses require cyclic spacing including overnight", () => {
  assert.deepEqual(getDailyScheduleWarnings({ frequency: "every 8 hours", times: ["06:00", "14:00", "22:00"] }), []);
  assert.deepEqual(getDailyScheduleWarnings({ frequency: "q12h", times: ["08:00", "20:00"] }), []);
  assert.deepEqual(getDailyScheduleWarnings({ frequency: "every 24 hours", times: ["08:00"] }), []);
  for (const input of [
    { frequency: "every 8 hours", times: ["08:00", "14:00", "20:00"] },
    { frequency: "q12h", times: ["08:00", "19:00"] },
    { frequency: "every 12 hours", times: ["08:00"] },
    { frequency: "BID", times: ["08:00"] },
    { frequency: "TID", times: ["08:00", "20:00"] },
  ]) assert.ok(getDailyScheduleWarnings(input).length, JSON.stringify(input));
});

test("fractional, decimal, negative duration fragments and invalid doses remain unfilled", () => {
  for (const duration of ["1/2 day", "1 / 2 days", "1.5 days", "1. 5 days", "-2 days", "- 2 days"]) {
    assert.equal(parsePrescription(`MED-A 5mg 1 tablet x ${duration}`)[0].durationDays, null, duration);
  }
  for (const dose of ["1/0 tablet", "0 tablet", "-1 tablet", "1/-2 tablets"]) {
    const [med] = analyzePrescription(`MED-A 5mg ${dose} QD 08:00 x5d`);
    assert.equal(med.dose, "", dose);
    assert.equal(med.readyForConfirmation, false, dose);
  }
  assert.equal(parsePrescription("MED-A 5mg - 1 tab BID x5d")[0].dose, "1 tab");
});
