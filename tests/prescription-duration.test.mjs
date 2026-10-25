import test from "node:test";
import assert from "node:assert/strict";
import { getPrescriptionDurationStatus } from "../server/prescription-duration.mjs";

const undated = (changes = {}) => ({
  durationDays: null, durationStatus: "not_written",
  sourceText: "MED-A 10 mg 1 tablet BID", ...changes,
});

test("absent duration evidence requires an explicit clean no-end-date classification", () => {
  assert.equal(getPrescriptionDurationStatus(undated()), "not_written");
  assert.equal(getPrescriptionDurationStatus(undated({sourceText: "MED-A 10 mg 1 tablet BID at 08:00 and 20:00"})), "not_written");
  assert.equal(getPrescriptionDurationStatus(undated({durationDays: 0})), "not_written");
  for (const frequency of ["once a day", "twice a day", "three times a day", "1 tablet a day", "1 tab per day"])
    assert.equal(getPrescriptionDurationStatus(undated({sourceText: `MED-A 10 mg ${frequency}`})), "not_written", frequency);
  for (const changes of [{ durationStatus: undefined }, { durationStatus: "unclear" },
    { sourceText: "" }, { sourceText: "MED-A 10 mg 1 tablet BID [unclear]" },
    { sourceText: "MED-A 10 mg 1 tablet BID ?" }])
    assert.equal(getPrescriptionDurationStatus(undated(changes)), "unclear");
});

test("written and unsupported duration directives cannot masquerade as absent end dates", () => {
  for (const directive of ["for 5 days", "for seven days", "for a day", "for 1/2 day", "for 2 weeks",
    "for 3 months", "for 180 days", "x7", "2/52", "until review", "stop on 2026-11-05",
    "duration: illegible", "end date: 2026-11-05", "course length unclear"])
    assert.equal(getPrescriptionDurationStatus(undated({ sourceText: `MED-A 10 mg 1 tablet BID ${directive}` })), "unclear", directive);
});

test("valid days remain prescribed days while contradictory status and invalid values fail closed", () => {
  assert.equal(getPrescriptionDurationStatus({ durationDays: 5 }), "written");
  for (const m of [{ durationDays: 5, durationStatus: "unclear" },
    { durationDays: 5, durationStatus: "not_written" },
    { durationDays: 91, durationStatus: "not_written" }, { durationDays: "5" }, null])
    assert.equal(getPrescriptionDurationStatus(m), "unclear");
});

test("dispensed quantity is never turned into treatment duration", () => {
  assert.equal(getPrescriptionDurationStatus(undated({ sourceText: "MED-A 10 mg 1 tablet BID dispense 30 tablets" })), "not_written");
  assert.equal(getPrescriptionDurationStatus({ durationDays: null, sourceText: "MED-A 10 mg 1 tablet BID dispense 30 tablets" }), "unclear");
});
