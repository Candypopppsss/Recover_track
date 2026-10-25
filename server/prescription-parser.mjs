// Extract only instructions represented in the OCR text. Recognition confidence
// never makes a medicine name or an omitted instruction safe to guess.
import { getPrescriptionDurationStatus } from "./prescription-duration.mjs";
const NUMBER = String.raw`\d+(?:\.\d+)?`;
const UNIT = String.raw`(?:mcg|μg|µg|ug|mg|g|ml|iu|units?)`;
const STRENGTH = new RegExp(
  String.raw`(?<![\w.])${NUMBER}(?:\s*\/\s*${NUMBER})?\s*${UNIT}(?:\s*\/\s*(?:${NUMBER}\s*)?ml)?\b(?:\s*\+\s*${NUMBER}\s*${UNIT}\b)*`,
  "i",
);
const QUANTITY = String.raw`(?:\d+\s+\d+\s*\/\s*\d+|\d+\s*\/\s*\d+|\d+(?:\.\d+)?|½|¼|¾)`;
const DOSE = new RegExp(String.raw`(?<![-\w./])${QUANTITY}\s*(?:tablets?|tabs?|capsules?|caps?|puffs?|drops?|sachets?|spoonfuls?|tsp|teaspoons?|ml)\b`, "i");
const DOSE_QUANTITY = new RegExp(`^${QUANTITY}`);
const DURATION = /(?<![-\w./])(?:for\s+|[x×]\s*)?(\d{1,3})\s*(days?|weeks?|d|wks?|w)\b/i;
const FREQUENCY = /\b(?:as\s+needed|when\s+required|every\s+other\s+day|alternate\s+days?|once\s+daily|twice\s+daily|three\s+times\s+(?:daily|a\s+day)|four\s+times\s+(?:daily|a\s+day)|morning|afternoon|evening|at\s+night|night|bedtime|daily|QOD|QD|OD|BD|BID|TID|TDS|QID|QDS|HS|QHS|SOS|PRN|every\s+\d+(?:\.\d+)?\s+(?:hours?|hrs?)|q\s*\d+(?:\.\d+)?\s*h)\b/i;
const AS_NEEDED = /\b(?:PRN|SOS|as\s+needed|when\s+required)\b/i;
const NON_DAILY = /\b(?:QOD|every\s+other\s+(?:day|week)|alternate\s+days?|weekly|biweekly|fortnightly|monthly|once\s+a\s+week|every\s+(?:[2-9]|\d{2,})\s+days?)\b/i;
const DOSE_PATTERN = /(?<![\d/])(?:\d+(?:\/\d+)?|½|¼|¾)\s*[-–]\s*(?:\d+(?:\/\d+)?|½|¼|¾)\s*[-–]\s*(?:\d+(?:\/\d+)?|½|¼|¾)(?:\s*[-–]\s*(?:\d+(?:\/\d+)?|½|¼|¾))?(?![\d/])/;
const FORM_PREFIX = /^(?:(?:\d+[.)]|[-•*])\s*)?(?:tab(?:let)?|cap(?:sule)?|syrup|syp|inj(?:ection)?|T(?=\.)|C(?=\.))\.?\s+/i;
const NAME_PREFIX = /^\s*(?:(?:\d+[.)]|[-•*])\s*)?(?:(?:tab(?:let)?|cap(?:sule)?|syrup|syp|inj(?:ection)?|T(?=\.)|C(?=\.))\.?\s+)?/i;
const NO_NAME = /^(?:patient|doctor|dr|date|address|hospital|clinic|medical\s+cent(?:re|er)|age|name|prescription|rx|take|use|apply|continue|instructions|frequency|duration|morning|afternoon|evening|night|for|after|before|once|twice|three|every|signature|registration|licen[cs]e|phone|mobile|diagnosis|history|blood\s+pressure|bp|pulse|weight|height)\b/i;
const stripSeparators = (value) => value.replace(/^[ |,;:\-–]+|[ |,;:\-–]+$/g, "");
const durationNeedsReview = (sourceText) => getPrescriptionDurationStatus({
  sourceText, durationDays: null, durationStatus: "not_written",
}) === "unclear";

function explicitTimes(text) {
  const times = [];
  const expression = /\b(0?[1-9]|1[0-2])(?::([0-5]\d))?\s*([ap])\.?m\.?(?=\s|$|[,;|])|\b([01]?\d|2[0-3]):([0-5]\d)\b(?!\s*[ap]\.?m)/gi;
  for (const match of text.matchAll(expression)) {
    if (match[3]) {
      const hour = Number(match[1]) % 12 + (match[3].toLowerCase() === "p" ? 12 : 0);
      times.push(`${String(hour).padStart(2, "0")}:${match[2] || "00"}`);
    } else times.push(`${match[4].padStart(2, "0")}:${match[5]}`);
  }
  return [...new Set(times)].sort();
}

function groupsFromText(text) {
  const lines = String(text ?? "")
    .split(/\r\n|[\n\r\v\f\x1c-\x1e\u0085\u2028\u2029]|;(?=\s*(?:\d+[.)]\s*)?(?:tab|cap|syrup|syp|inj)\b)/i)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const groups = [];
  let current = null;
  for (const line of lines) {
    const cleaned = stripSeparators(line.replace(NAME_PREFIX, ""));
    if (NO_NAME.test(cleaned)) {
      // A meal instruction is a continuation; a patient/header line is not.
      if (current && (/^(?:after|before|with|without)\s+(?:food|meals?|breakfast|lunch|dinner|water)/i.test(line) ||
          /^(?:morning|afternoon|evening|night|at\s+night|once|twice|three|four|daily|every|for|take)\b/i.test(line) &&
          (FREQUENCY.test(line) || DURATION.test(line) || DOSE.test(line) || durationNeedsReview(line)) ||
          /^(?:duration|course\s+length|until|till|stop|stopping|discontinue|discontinuing|end\s*date)\b/i.test(line))) {
        current.lines.push(line);
      } else current = null;
      continue;
    }
    const strength = STRENGTH.exec(line);
    const namedBeforeStrength = strength && /[A-Za-z]/.test(stripSeparators(line.slice(0, strength.index).replace(NAME_PREFIX, "")));
    const namedStart = FORM_PREFIX.test(line) || /^(?:\d+[.)]\s*)?MED[- ]?[A-Z]\b/i.test(line);
    if (namedBeforeStrength || namedStart) {
      current = { lines: [line] };
      groups.push(current);
    } else if (current && (DOSE.test(line) || DURATION.test(line) || FREQUENCY.test(line) || DOSE_PATTERN.test(line) || strength || explicitTimes(line).length || durationNeedsReview(line))) {
      current.lines.push(line);
    } else current = null;
  }
  return groups;
}

function candidateFromGroup(group) {
  const line = group.lines.join(" | ");
  const first = group.lines[0];
  const strength = STRENGTH.exec(line);
  let prefix;
  if (strength) prefix = line.slice(0, strength.index);
  else if (FORM_PREFIX.test(first) || /^(?:\d+[.)]\s*)?MED[- ]?[A-Z]\b/i.test(first)) {
    const rest = first.replace(NAME_PREFIX, "");
    const boundary = /\s+(?=\d|½|¼|¾|OD\b|QD\b|QOD\b|BD\b|BID\b|TID\b|TDS\b|QID\b|HS\b|SOS\b|PRN\b|for\b|[x×]\s*\d)/i.exec(rest);
    prefix = boundary ? rest.slice(0, boundary.index) : rest;
  } else return null;
  const name = stripSeparators(prefix.replace(NAME_PREFIX, ""));
  if (!name || name.length > 120 || NO_NAME.test(name) || !/[A-Za-z]/.test(name)) return null;
  const rawDose = DOSE.exec(strength ? line.slice(strength.index + strength[0].length) : line);
  const doseAmount = rawDose && quantity(DOSE_QUANTITY.exec(rawDose[0])[0]);
  const dose = Number.isFinite(doseAmount) && doseAmount > 0 ? rawDose : null;
  const unsupportedDuration = /(?:\d+\s*\/\s*[-+]?\s*\d+|\d+\s*\.\s*\d+|-\s*\d+)\s*(?:days?|weeks?|d|wks?|w)\b/i.test(line);
  const duration = unsupportedDuration ? null : DURATION.exec(line);
  const pattern = DOSE_PATTERN.exec(line);
  const frequency = AS_NEEDED.exec(line) || NON_DAILY.exec(line) || FREQUENCY.exec(line);
  let days = duration ? Number(duration[1]) * (/^(?:week|wk|w)/i.test(duration[2]) ? 7 : 1) : null;
  if (days !== null && (days < 1 || days > 180)) days = null;
  const instructions = /\b(?:after|before|with|without)\s+(?:food|meals?|breakfast|lunch|dinner|water)\b[^|;]*/i.exec(line)?.[0].trim() || "";
  return {
    name,
    strength: strength?.[0].trim() || "",
    dose: dose?.[0].trim() || "",
    frequency: frequency?.[0].trim() || pattern?.[0].trim() || "",
    instructions,
    times: explicitTimes(line),
    durationDays: days,
    reviewRequired: true,
  };
}

export function parsePrescription(text) {
  return groupsFromText(text).map(candidateFromGroup).filter(Boolean).slice(0, 30);
}

function quantity(value) {
  const t = value.trim();
  if ({ "½": 0.5, "¼": 0.25, "¾": 0.75 }[t] !== undefined) return { "½": 0.5, "¼": 0.25, "¾": 0.75 }[t];
  const mixed = /^(\d+)\s+(\d+)\s*\/\s*(\d+)$/.exec(t);
  if (mixed) return Number(mixed[3]) > 0 ? Number(mixed[1]) + Number(mixed[2]) / Number(mixed[3]) : NaN;
  const [n, d] = t.split("/").map(Number);
  return d === undefined ? n : d > 0 ? n / d : NaN;
}

const EYE_CONTEXT = /\b(?:eyes?|eye[ -]?drops?|drops?|ophthalmic)\b/i;

export function getDailyScheduleWarnings({ frequency = "", dose = "", instructions = "", times = [] } = {}) {
  const text = `${frequency} ${dose} ${instructions}`;
  const warnings = [];
  const asNeeded = AS_NEEDED.test(text);
  const nonDaily = NON_DAILY.test(text) || /\b(?:fortnightly|monthly|every\s+(?:[2-9]|\d{2,})\s+days?)\b/i.test(text);
  const ambiguousEye = /\bOD\b/i.test(frequency) && EYE_CONTEXT.test(`${dose} ${instructions}`);
  if (asNeeded) warnings.push("As-needed instructions require a separate plan; do not create a fixed daily schedule.");
  if (nonDaily) warnings.push("This is not a daily course; confirm the prescribed interval before scheduling.");
  if (ambiguousEye) warnings.push("OD may describe the right eye in these instructions; confirm the route and frequency before scheduling.");
  const rawDose = DOSE.exec(dose);
  if (rawDose) {
    const amount = quantity(DOSE_QUANTITY.exec(rawDose[0])[0]);
    if (!Number.isFinite(amount) || amount <= 0) warnings.push("The recorded dose quantity is invalid; confirm it before scheduling.");
  }
  const pattern = DOSE_PATTERN.exec(text);
  const amounts = pattern?.[0].split(/[-–]/).map(quantity);
  if (amounts && (amounts.some((amount) => !Number.isFinite(amount) || amount < 0) || !amounts.some((amount) => amount > 0))) {
    warnings.push("The recorded dose pattern is invalid; confirm it before scheduling.");
  } else if (amounts && new Set(amounts.filter((amount) => amount > 0)).size > 1) {
    warnings.push("Dose amounts differ across the day; a single fixed-dose schedule cannot represent this pattern.");
  }
  const interval = /\b(?:every\s+(\d+(?:\.\d+)?)\s+(?:hours?|hrs?)|q\s*(\d+(?:\.\d+)?)\s*h(?:ours?)?)\b/i.exec(text);
  const hours = interval ? Number(interval[1] || interval[2]) : null;
  let count = amounts ? amounts.filter((amount) => amount > 0).length : null;
  const recordedCounts = new Set();
  for (const [expression, n] of [
    [/\b(?:QD|OD|HS|QHS|once\s+daily)\b/i, 1],
    [/\b(?:BID|BD|twice\s+daily)\b/i, 2],
    [/\b(?:TID|TDS|three\s+times\s+(?:daily|a\s+day))\b/i, 3],
    [/\b(?:QID|QDS|four\s+times\s+(?:daily|a\s+day))\b/i, 4],
  ]) if (expression.test(frequency) && !(n === 1 && ambiguousEye)) recordedCounts.add(n);
  if (count) recordedCounts.add(count);
  if (recordedCounts.size > 1) warnings.push("The recorded frequency instructions conflict; confirm the intended frequency before scheduling.");
  if (!count && recordedCounts.size === 1) count = [...recordedCounts][0];
  if (hours !== null) {
    if (!(hours > 0) || hours > 24 || 24 % hours !== 0) {
      warnings.push("This hour interval cannot be represented by a repeating daily schedule.");
    } else {
      const expected = 24 / hours;
      if (count && count !== expected) warnings.push("The recorded dose count conflicts with the hour interval.");
      count = expected;
      if (times.length) {
        const minutes = times.map((time) => /^([01]\d|2[0-3]):([0-5]\d)$/.test(time) ? Number(time.slice(0, 2)) * 60 + Number(time.slice(3)) : NaN).sort((a, b) => a - b);
        if (minutes.length !== expected || minutes.some((minute, index) => !Number.isFinite(minute) || (index === minutes.length - 1 ? minutes[0] + 1440 : minutes[index + 1]) - minute !== hours * 60)) {
          warnings.push("The selected clock times do not maintain the prescribed hour interval throughout the day and overnight.");
        }
      }
    }
  }
  if (!asNeeded && !nonDaily && !ambiguousEye && count && times.length && times.length !== count) warnings.push("The number of explicit clock times does not match the recorded frequency.");
  return [...new Set(warnings)];
}

// Optional provenance/readiness information for the review interface. The base
// parser deliberately retains its established response shape for local adapters.
export function analyzePrescription(text) {
  return groupsFromText(text).map((group) => {
    const medication = candidateFromGroup(group);
    if (!medication) return null;
    const sourceText = group.lines.join("\n");
    const pattern = DOSE_PATTERN.exec(sourceText);
    const dosePattern = pattern ? pattern[0].split(/[-–]/).map(quantity) : null;
    const asNeeded = AS_NEEDED.test(sourceText);
    const nonDaily = NON_DAILY.test(sourceText);
    const interval = /\b(?:every\s+(\d+(?:\.\d+)?)\s+(?:hours?|hrs?)|q\s*(\d+(?:\.\d+)?)\s*h)\b/i.exec(sourceText);
    const intervalHours = interval ? Number(interval[1] || interval[2]) : null;
    const label = medication.frequency.toUpperCase();
    let dosesPerDay = null;
    if (!asNeeded && !nonDaily) {
      if (dosePattern) dosesPerDay = dosePattern.filter((amount) => amount > 0).length;
      else if (intervalHours && intervalHours <= 24 && 24 % intervalHours === 0) dosesPerDay = 24 / intervalHours;
      else if (/^(?:QD|OD|HS|QHS|DAILY|ONCE DAILY|MORNING|AFTERNOON|EVENING|AT NIGHT|NIGHT|BEDTIME)$/.test(label)) dosesPerDay = 1;
      else if (/^(?:BID|BD|TWICE DAILY)$/.test(label)) dosesPerDay = 2;
      else if (/^(?:TID|TDS|THREE TIMES (?:DAILY|A DAY))$/.test(label)) dosesPerDay = 3;
      else if (/^(?:QID|QDS|FOUR TIMES (?:DAILY|A DAY))$/.test(label)) dosesPerDay = 4;
    }
    const missingFields = ["name", "strength", "dose"].filter((key) => !medication[key]);
    if (!medication.times.length) missingFields.push("times");
    if (!medication.durationDays || medication.durationDays > 90) missingFields.push("durationDays");
    const warnings = getDailyScheduleWarnings({ ...medication, instructions: `${medication.instructions} ${pattern?.[0] || ""}` });
    if (/\bOD\b/i.test(medication.frequency) && EYE_CONTEXT.test(`${medication.dose} ${medication.instructions}`)) dosesPerDay = null;
    return {
      ...medication,
      sourceText,
      durationStatus: getPrescriptionDurationStatus({
        ...medication, sourceText,
        durationStatus: medication.durationDays === null ? "not_written" : undefined,
      }),
      missingFields,
      scheduleHints: { dosesPerDay, intervalHours, asNeeded, nonDaily, dosePattern, exactTimes: medication.times.length > 0 },
      warnings,
      readyForConfirmation: missingFields.length === 0 && warnings.length === 0,
    };
  }).filter(Boolean).slice(0, 30);
}
