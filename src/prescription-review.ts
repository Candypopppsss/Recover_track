export interface ReviewFields {
  name?: string;
  strength?: string;
  dose?: string;
  durationDays?: number | string | null;
  scheduleMode?: "fixed" | "ongoing";
  noEndDateConfirmed?: boolean;
  times?: string[];
}

export function missingPrescriptionFields(draft: ReviewFields): string[] {
  const missing: string[] = [];
  if (!draft.name?.trim()) missing.push("medication name");
  if (!draft.strength?.trim()) missing.push("strength");
  if (!draft.dose?.trim()) missing.push("amount per dose");
  const days = Number(draft.durationDays);
  const ongoingConfirmed = draft.scheduleMode === "ongoing" && draft.durationDays === null && draft.noEndDateConfirmed === true;
  if (!ongoingConfirmed && (!Number.isInteger(days) || days < 1 || days > 90))
    missing.push("duration");
  if (!draft.times?.length || draft.times.some((time) => !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)))
    missing.push("daily times");
  return missing;
}

// These are optional reminder preferences, never extracted prescription times.
// As-needed, alternating-day and interval instructions need a prescribed plan.
export function dailyReminderSuggestion(frequency?: string): {
  label: string;
  times: string[];
} | null {
  const value = frequency?.trim().toLowerCase().replace(/\./g, "").replace(/\s+/g, " ");
  if (!value || /\b(?:prn|sos|qod|alternate|every|as needed|as required|taper)\b/.test(value))
    return null;
  if (/^(?:bd|bid|twice daily|twice a day|1\s*-\s*0\s*-\s*1)$/.test(value))
    return { label: "Twice daily", times: ["08:00", "20:00"] };
  if (/^(?:tid|tds|three times daily|three times a day|1\s*-\s*1\s*-\s*1)$/.test(value))
    return { label: "Three times daily", times: ["08:00", "14:00", "20:00"] };
  if (/^(?:qid|qds|four times daily|four times a day)$/.test(value))
    return { label: "Four times daily", times: ["08:00", "12:00", "16:00", "20:00"] };
  if (/^(?:hs|at night|night|at bedtime|bedtime)$/.test(value))
    return { label: "At bedtime", times: ["22:00"] };
  if (/^(?:qd|daily|once daily|once a day|morning|1\s*-\s*0\s*-\s*0)$/.test(value))
    return { label: "Once daily", times: ["08:00"] };
  if (/^(?:evening|0\s*-\s*0\s*-\s*1)$/.test(value))
    return { label: "Evening", times: ["20:00"] };
  // OD can also refer to the right eye. Keep it visible for review.
  return null;
}

export function frequencyLabel(frequency?: string): string {
  if (!frequency) return "";
  return dailyReminderSuggestion(frequency)?.label || frequency;
}
