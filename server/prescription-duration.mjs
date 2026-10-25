const text = (value) => typeof value === "string" ? value.trim() : "";
const UNCLEAR = /\b(?:unclear|illegible|unreadable|unread)\b|\?/i;
const WORD_AMOUNT = String.raw`(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fourteen|fifteen|twenty|thirty|sixty|ninety|a|an)`;
// Word amounts need a separator before abbreviated units: "and" is not "an d".
const AMOUNT = String.raw`(?:\d+(?:[./-]\d+)*\s*|${WORD_AMOUNT}\s+)`;
const DURATION = new RegExp(String.raw`\b${AMOUNT}(?:days?|d|weeks?|wks?|w|months?|mos?|years?|yrs?)\b|(?:^|\s)[x×]\s*\d|\b\d+\s*\/\s*(?:7|12|52)\b|\b(?:duration|until|till|stop|stopping|discontinue|discontinuing|end\s*date|course\s*length)\b`, "i");

/**
 * Classify evidence only. An absent end date is not a prescribed indefinite
 * course; consumers must obtain separate consent for ongoing reminders.
 * Legacy nulls are deliberately not evidence that no duration was written.
 */
export function getPrescriptionDurationStatus(medication) {
  if (!medication || typeof medication !== "object") return "unclear";
  if (medication.durationStatus === "unclear") return "unclear";
  const days = medication.durationDays;
  if (Number.isInteger(days) && days >= 1 && days <= 90) {
    return medication.durationStatus === "not_written" ? "unclear" : "written";
  }
  // Older upload drafts represented a missing value as zero. Zero is never
  // a course length, but still needs explicit absent-end-date evidence below.
  if (days !== null && days !== undefined && days !== 0) return "unclear";
  if (medication.durationStatus !== "not_written") return "unclear";
  const source = text(medication.sourceText);
  // "Once a day" describes frequency, while "for a day" describes a course.
  const durationContext = source
    .replace(/\b(?:once|twice|three|four|five|six|[1-6])(?:\s+times?)?\s+a\s+day\b/gi, " ")
    .replace(/\b(?:\d+(?:\.\d+)?|one|two|three|four|five|six)\s*(?:tabs?|tablets?|caps?|capsules?|drops?|puffs?|ml)\s+(?:a|per)\s+day\b/gi, " ");
  if (!source || UNCLEAR.test(source) || DURATION.test(durationContext)) return "unclear";
  return "not_written";
}
