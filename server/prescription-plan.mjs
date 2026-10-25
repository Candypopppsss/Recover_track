import { getDailyScheduleWarnings } from "./prescription-parser.mjs";
import { getPrescriptionDurationStatus } from "./prescription-duration.mjs";
import { addDays, localDateTimeToUTC, validDate, validTimeZone, ONGOING_REMINDER_DAYS } from "./scheduling.mjs";

const CLOCK = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const UNCLEAR = /\[(?:unclear|illegible|\?)\]|\b(?:unreadable|illegible)\b/i;
const PLACEHOLDER = /^(?:unknown|unclear|n[/.\-\s]*a\.?|not[\s_-]+(?:specified|read|provided))$/i;
const text = (value) => typeof value === "string" ? value.trim() : "";
const fail = (message) => { throw Object.assign(new Error(message), { status: 400 }); };

const DATE_OR_DAY = String.raw`(?:today|tomorrow|tonight|(?:next\s+)?(?:day|week|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)|\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}[-/]\d{1,2}(?:[-/]\d{2,4})?|\d{1,2}\s+(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)(?:\s+\d{2,4})?|(?:in\s+)?\d+\s+(?:days?|weeks?))`;
const START_DIRECTIVE = new RegExp(String.raw`\b(?:(?:start(?:ing)?|begin(?:ning)?|commence|commencing)\s+(?:(?:all\s+)?(?:medicines?|medications?|meds?|tablets?|capsules?|treatment|course)\s+)?(?:(?:on|from|after)\s+|date\s*:\s*)?${DATE_OR_DAY}|from\s+(?:tomorrow|\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}[-/]\d{1,2}(?:[-/]\d{2,4})?))\b`, "i");
const DOSE_AMOUNT = String.raw`(?:\d+(?:\s*\/\s*\d+|\.\d+)?|half|one|two|three|four|½|¼|¾)\s*(?:tablets?|tabs?|capsules?|caps?|ml|drops?|puffs?|units?|mcg|mg|g)\b`;
const STAGED_DOSE = new RegExp(String.raw`${DOSE_AMOUNT}[\s\S]{0,100}\b(?:then|followed\s+by|after\s+that)\b[\s\S]{0,60}${DOSE_AMOUNT}`, "i");
const GLOBAL_MEDICATION_SCOPE = /\b(?:all|both)(?:\s+of)?\s+(?:the\s+)?(?:above\s+)?(?:medications?|medicines?|meds?|drugs?|tablets?|capsules?)\b/i;
const GLOBAL_COURSE_HINT = /\b(?:duration|course\s+(?:length|duration)|until|till|stop(?:ping)?|discontinu(?:e|ing)|end\s*date)\b|\bfor\s*(?:\d|one\b|two\b|three\b|four\b|five\b|six\b|seven\b|eight\b|nine\b|ten\b|a\s+(?:day|week|month|year)\b|an\s+hour\b|\[?(?:unclear|illegible)\b|\?)|\b\d+\s*(?:days?|weeks?|months?|years?)\b/i;

function hasGlobalCourseDirective(value) {
  // A different medication's duration elsewhere in the document is not a
  // shared end date. Require global scope and a course hint in the same clause.
  return value.split(/[\r\n;]+|[.!](?:\s|$)/).some(clause =>
    GLOBAL_MEDICATION_SCOPE.test(clause) && GLOBAL_COURSE_HINT.test(clause));
}

function directiveWarnings(value) {
  const warnings = [];
  if (START_DIRECTIVE.test(value)) warnings.push("This prescription specifies when to start. Ask your care team to confirm its start date before automatic scheduling.");
  if (/\btaper(?:ing)?\b|\b(?:reduce|increase|decrease|change)\s+(?:the\s+)?dose\b/i.test(value) || STAGED_DOSE.test(value)) warnings.push("This prescription changes the dose during the course. It needs a separate dosing plan.");
  if (/\b(?:if|when)\s+(?:needed|required|pain)\b/i.test(value)) warnings.push("This medication is conditional. It cannot become a fixed daily schedule.");
  return warnings;
}

function suggestedTimes(frequency) {
  const label = frequency.toLowerCase().replace(/\./g, "").replace(/\s+/g, " ").trim();
  // These are proposed reminder preferences, never transcription results.
  // OD can also describe an eye, so it intentionally receives no proposal.
  if (/^(?:bd|bid|twice daily|twice a day)$/.test(label)) return ["08:00", "20:00"];
  if (/^(?:tid|tds|three times daily|three times a day)$/.test(label)) return ["08:00", "14:00", "20:00"];
  if (/^(?:qid|qds|four times daily|four times a day)$/.test(label)) return ["08:00", "12:00", "16:00", "20:00"];
  if (/^(?:qd|daily|once daily|once a day|morning)$/.test(label)) return ["08:00"];
  if (label === "afternoon") return ["14:00"];
  if (label === "evening") return ["20:00"];
  if (/^(?:hs|qhs|at night|night|at bedtime|bedtime)$/.test(label)) return ["22:00"];
  const pattern = label.match(/^(\d+(?:\/\d+)?)\s*[-–]\s*(\d+(?:\/\d+)?)\s*[-–]\s*(\d+(?:\/\d+)?)(?:\s*[-–]\s*(\d+(?:\/\d+)?))?$/);
  if (!pattern) return [];
  const quantities = pattern.slice(1).filter(value => value !== undefined).map(value => {
    const [n, d] = value.split("/").map(Number);
    return d === undefined ? n : d > 0 ? n / d : NaN;
  });
  const nonzero = quantities.filter(amount => amount > 0);
  if (quantities.some(amount => !Number.isFinite(amount) || amount < 0) || !nonzero.length || new Set(nonzero).size !== 1) return [];
  const slots = quantities.length === 4 ? ["08:00", "12:00", "16:00", "20:00"] : ["08:00", "14:00", "20:00"];
  return slots.filter((_, index) => quantities[index] > 0);
}

/**
 * Prepare a separate reviewable plan without modifying the extracted fields.
 * missingFields uses stable keys: name, strength, dose, times, durationDays.
 * Suggested clock times require a separate explicit acceptance at confirmation.
 * A verified absent end date uses a separate reminder horizon; durationDays
 * stays null and does not become an invented treatment course.
 */
export function buildPrescriptionPlan(medications, { startDate, timeZone, prescriptionText = "" } = {}) {
  if (!validDate(startDate)) fail("Choose a valid schedule start date.");
  if (typeof timeZone !== "string" || !timeZone.trim() || !validTimeZone(timeZone)) fail("Choose a valid patient timezone.");
  if (!Array.isArray(medications) || medications.length > 15) fail("A prescription plan needs at most 15 medications.");
  // Whole-document text is used only for these unsupported directives. It is
  // deliberately excluded from dose-pattern parsing: a header date is not a dose.
  const globalDirectives = directiveWarnings(text(prescriptionText));
  const globalCourseDirective = hasGlobalCourseDirective(text(prescriptionText));

  const planned = medications.map(raw => {
    const source = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    const durationStatus = getPrescriptionDurationStatus(source);
    const ongoing = durationStatus === "not_written" &&
      (source.durationDays === null || source.durationDays === 0);
    const fixedDuration = durationStatus === "written";
    const item = {
      candidateId: text(source.candidateId),
      name: text(source.name),
      strength: text(source.strength),
      dose: text(source.dose),
      instructions: text(source.instructions),
      frequency: text(source.frequency),
      color: ["purple", "green", "amber", "blue"].includes(source.color) ? source.color : "purple",
      startDate,
      scheduleMode: ongoing ? "ongoing" : "fixed",
      durationDays: ongoing ? null : fixedDuration ? source.durationDays : 0,
      ...(ongoing ? { reminderHorizonDays: ONGOING_REMINDER_DAYS } : {}),
      times: [],
      timeSource: "missing",
      missingFields: [],
      blockedReasons: [],
      ready: false,
    };
    for (const [key, max] of [["name", 120], ["strength", 80], ["dose", 80]]) {
      if (!item[key] || item[key].length > max || UNCLEAR.test(item[key]) || PLACEHOLDER.test(item[key]) || !/[\p{L}\p{N}]/u.test(item[key])) item.missingFields.push(key);
    }
    if (!ongoing && !item.durationDays) item.missingFields.push("durationDays");

    const writtenTimes = Array.isArray(source.times) ? source.times : [];
    const validWrittenTimes = writtenTimes.length <= 6 && writtenTimes.every(value => typeof value === "string" && CLOCK.test(value)) && new Set(writtenTimes).size === writtenTimes.length;
    if (writtenTimes.length && validWrittenTimes) {
      item.times = [...writtenTimes].sort();
      item.timeSource = "prescription";
    } else if (writtenTimes.length) {
      item.blockedReasons.push("Some written times could not be read reliably. Check the prescription before scheduling.");
    }

    const context = `${item.instructions} ${text(source.sourceText)}`;
    if (ongoing && globalCourseDirective)
      item.blockedReasons.push("The prescription has a shared course or stop instruction. Check that instruction before using reminders with no end date.");
    item.blockedReasons.push(...globalDirectives, ...directiveWarnings(`${item.frequency} ${item.dose} ${context}`));
    item.blockedReasons.push(...getDailyScheduleWarnings({ ...item, instructions: context }));
    if (source.scheduleSupported === false) {
      const existing = Array.isArray(source.scheduleWarnings) ? source.scheduleWarnings.filter(value => typeof value === "string" && value.trim()) : [];
      item.blockedReasons.push(...(existing.length ? existing : ["This medication needs a different dosing plan before it can be scheduled."]));
    }
    if (/(?:^|\s)-\s*\d/.test(item.dose) || /\d+\s*\/\s*0\b/.test(item.dose)) {
      item.blockedReasons.push("The dose amount is not valid. Check the prescribed amount before scheduling.");
    }
    const intervalBased = /\b(?:every\s+\d+(?:\.\d+)?\s+(?:hours?|hrs?)|q\s*\d+(?:\.\d+)?\s*h)\b/i.test(`${item.frequency} ${context}`);
    if (!writtenTimes.length && intervalBased) item.blockedReasons.push("This interval-based course needs its prescribed starting time before a schedule can be created.");

    if (!writtenTimes.length && !item.blockedReasons.length) {
      const proposed = suggestedTimes(item.frequency);
      if (proposed.length) {
        item.times = proposed;
        item.timeSource = "suggested";
        item.blockedReasons.push(...getDailyScheduleWarnings({ ...item, instructions: context }));
      }
    }
    if (!item.times.length) item.missingFields.push("times");
    item.blockedReasons = [...new Set(item.blockedReasons)];
    if (!item.missingFields.length && !item.blockedReasons.length) {
      try {
        // Validate every day, including a possible daylight-saving transition.
        const days = ongoing ? ONGOING_REMINDER_DAYS : item.durationDays;
        for (let day = 0; day < days; day++)
          for (const time of item.times) localDateTimeToUTC(addDays(startDate, day), time, timeZone);
      } catch (error) {
        item.blockedReasons.push(error.message);
      }
    }
    item.ready = item.missingFields.length === 0 && item.blockedReasons.length === 0;
    return item;
  });

  // Counts include only complete, supported courses; incomplete rows never
  // imply that a partial regimen is ready to start.
  const complete = planned.filter(item => item.ready);
  return {
    medications: planned,
    ready: planned.length > 0 && complete.length === planned.length,
    requiresTimeAcceptance: planned.some(item => item.timeSource === "suggested"),
    requiresNoEndDateAcceptance: planned.some(item => item.scheduleMode === "ongoing"),
    reminderHorizonDays: ONGOING_REMINDER_DAYS,
    missingFieldCount: planned.reduce((sum, item) => sum + item.missingFields.length, 0),
    medicationCount: planned.length,
    dailyDoseCount: complete.reduce((sum, item) => sum + item.times.length, 0),
    totalDoseCount: complete.reduce((sum, item) => sum + item.times.length * (item.scheduleMode === "ongoing" ? ONGOING_REMINDER_DAYS : item.durationDays), 0),
    startDate,
    timeZone,
  };
}
