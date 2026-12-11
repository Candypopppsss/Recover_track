import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { parsePrescription, analyzePrescription } from "./prescription-parser.mjs";
import { readPrescriptionImage, PrescriptionOcrError } from "./prescription-ocr.mjs";
import { PrescriptionVisionError } from "./prescription-vision.mjs";
import { handwritingConsentMatches, handwritingProvider, readPrescriptionHandwriting } from "./prescription-handwriting.mjs";
export { parsePrescription };
import {
  addDays,
  dateInZone,
  validDate,
  validTimeZone,
} from "./scheduling.mjs";

const require = createRequire(import.meta.url);
const workerPath = require.resolve(
  "tesseract.js/src/worker-script/node/index.js",
);
const languagePath = require.resolve(
  "@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz",
);
const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
const MODEL_VERSION = "attention-rules-v1";
const MIME_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/tiff",
]);
const MOBILITY_ORDER = { resting: 0, assisted: 1, independent: 2 };
const ELAPSED_STATUSES = new Set(["taken", "missed", "skipped"]);

const riskSchema = z.object({
  doses: z
    .array(
      z.object({
        scheduledAt: z
          .string()
          .refine(
            (value) =>
              /(?:Z|[+-]\d{2}:\d{2})$/i.test(value) &&
              Number.isFinite(Date.parse(value)),
            "scheduledAt must include a valid timezone",
          ),
        status: z.enum(["upcoming", "due", "taken", "missed", "skipped"]),
      }),
    )
    .max(5000)
    .default([]),
  checkIns: z
    .array(
      z.object({
        date: z.string().refine(validDate, "Enter a valid date"),
        pain: z.number().int().min(0).max(10),
        mobility: z.enum(["resting", "assisted", "independent"]),
      }),
    )
    .max(365)
    .default([]),
  timeZone: z
    .string()
    .max(100)
    .refine(validTimeZone, "Unknown IANA timezone")
    .default("Asia/Kolkata"),
});

// Match Python's nearest-even rounding at the score and percentage boundaries.
function roundEven(value, digits = 0) {
  const scale = 10 ** digits;
  const scaled = value * scale;
  const floor = Math.floor(scaled);
  const rounded =
    scaled - floor === 0.5 ? floor + (floor % 2) : Math.round(scaled);
  return rounded / scale;
}

export function calculateRisk(input, now = new Date()) {
  const payload = riskSchema.parse(input);
  const timestamp = new Date(now).getTime();
  const today = dateInZone(new Date(timestamp), payload.timeZone);
  const doses = payload.doses
    .filter((dose) => {
      const time = Date.parse(dose.scheduledAt);
      return (
        time >= timestamp - 7 * 86400_000 &&
        time <= timestamp &&
        ELAPSED_STATUSES.has(dose.status)
      );
    })
    .sort((a, b) => Date.parse(a.scheduledAt) - Date.parse(b.scheduledAt));
  const daily = new Map();
  for (const checkIn of payload.checkIns) {
    if (checkIn.date >= addDays(today, -6) && checkIn.date <= today)
      daily.set(checkIn.date, checkIn);
  }
  const checkIns = [...daily.values()].sort((a, b) =>
    a.date.localeCompare(b.date),
  );
  const missed = doses.filter(
    (dose) => dose.status === "missed" || dose.status === "skipped",
  ).length;
  const rate = doses.length ? missed / doses.length : 0;
  let streak = 0;
  for (let index = doses.length - 1; index >= 0; index--) {
    if (doses[index].status === "taken") break;
    streak++;
  }
  const features = {
    observedDoses: doses.length,
    missedDoses: missed,
    missedRate: roundEven(rate, 4),
    currentMissedStreak: streak,
    recentCheckIns: checkIns.length,
  };
  const base = { experimental: true, modelVersion: MODEL_VERSION, features };
  if (doses.length < 3 && checkIns.length < 2) {
    return {
      ...base,
      score: null,
      level: "unavailable",
      explanation: [
        "Not enough recent records yet. At least 3 elapsed dose records or 2 daily check-ins are needed.",
        "This experimental attention indicator is not a diagnosis or a prediction of complications.",
      ],
    };
  }

  let score = rate * 50 + Math.min(streak, 3) * 5;
  const reasons = [];
  if (missed)
    reasons.push(
      `${missed} of ${doses.length} elapsed doses have no taken check-in in the last 7 days (${roundEven(rate * 100)}%).`,
    );
  else if (doses.length)
    reasons.push(
      `All ${doses.length} recorded elapsed doses were checked in as taken in the last 7 days.`,
    );
  if (streak >= 2)
    reasons.push(`The latest ${streak} elapsed doses are missed or skipped.`);
  if (checkIns.length) {
    const current = checkIns.at(-1);
    features.latestPain = current.pain;
    features.latestMobility = MOBILITY_ORDER[current.mobility];
    score += current.pain >= 7 ? 25 : current.pain >= 4 ? 10 : 0;
    reasons.push(`The latest self-reported pain score is ${current.pain}/10.`);
    score += { resting: 10, assisted: 5, independent: 0 }[current.mobility];
    if (checkIns.length >= 2) {
      const previous = checkIns.at(-2);
      const change = current.pain - previous.pain;
      features.painChange = change;
      if (change >= 2) {
        score += 15;
        reasons.push(
          `Reported pain rose by ${change} points since the previous daily check-in.`,
        );
      } else if (change <= -2)
        reasons.push(
          `Reported pain decreased by ${Math.abs(change)} points since the previous daily check-in.`,
        );
      if (
        MOBILITY_ORDER[current.mobility] < MOBILITY_ORDER[previous.mobility]
      ) {
        score += 10;
        reasons.push(
          `Reported mobility changed from ${previous.mobility} to ${current.mobility}.`,
        );
      }
    }
    if (current.mobility === "resting")
      reasons.push(
        "The latest check-in reports mostly resting. Expected mobility depends on the prescribed recovery plan.",
      );
    else if (current.mobility === "assisted")
      reasons.push("The latest check-in reports moving with assistance.");
    else reasons.push("The latest check-in reports moving independently.");
    if (current.date < addDays(today, -1))
      reasons.push(
        "The latest daily check-in is more than one day old; current symptoms are unknown.",
      );
  } else
    reasons.push(
      "No daily pain or mobility check-ins are available for the last 7 days.",
    );
  const rounded = Math.max(0, Math.min(100, roundEven(score)));
  reasons.push(
    "Experimental rule-based attention indicator; not a diagnosis, probability, or medication instruction.",
  );
  return {
    ...base,
    score: rounded,
    level: rounded >= 55 ? "high" : rounded >= 25 ? "moderate" : "low",
    explanation: reasons,
  };
}

class IntelligenceError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function authorized(request, expected) {
  if (!expected) return true;
  const actual = Buffer.from(request.headers.get("x-internal-token") || "");
  const saved = Buffer.from(expected);
  return actual.length === saved.length && timingSafeEqual(actual, saved);
}

export function createIntelligenceRequest({
  internalToken = process.env.INTERNAL_SERVICE_TOKEN || "",
  now = () => new Date(),
} = {}) {
  return async function intelligenceRequest(input, init) {
    const request = new Request(input, init);
    const route = new URL(request.url).pathname;
    if (request.method === "GET" && route === "/health") {
      return Response.json({
        status: "ok",
        ocr: "tesseract.js",
        ocrAvailable: existsSync(workerPath) && existsSync(languagePath),
        risk: MODEL_VERSION,
        experimental: true,
      });
    }
    if (!authorized(request, internalToken))
      return Response.json(
        { detail: "Internal authentication required" },
        { status: 401 },
      );
    try {
      if (request.method === "POST" && route === "/risk")
        return Response.json(calculateRisk(await request.json(), now()));
      if (request.method === "POST" && route === "/ocr") {
        const form = await request.formData();
        const file = form.get("file");
        const reader = form.get("reader") || "builtin";
        if (!["builtin", "vision"].includes(reader))
          throw new IntelligenceError(400, "Choose a supported prescription reader");
        const provider = handwritingProvider();
        if (reader === "vision") {
          const consent = form.get("externalProcessingConsent");
          if (consent !== "true")
            throw new IntelligenceError(400, "Agree to external image processing before using handwriting recognition.");
          if (!provider)
            throw new IntelligenceError(503, "Handwriting recognition is not connected. Use the built-in reader or contact the project owner.");
          if (!handwritingConsentMatches(provider, consent, form.get("externalProcessingProvider")))
            throw new IntelligenceError(400, "The handwriting provider changed. Reopen the scanner and review the consent notice.");
        }
        if (!file || typeof file.arrayBuffer !== "function")
          throw new IntelligenceError(422, "Choose a prescription image");
        if (!MIME_TYPES.has(file.type))
          throw new IntelligenceError(
            415,
            "Upload a JPG, PNG, WebP, or TIFF image",
          );
        if (file.size === 0)
          throw new IntelligenceError(400, "The uploaded file is empty");
        if (file.size > MAX_UPLOAD_BYTES)
          throw new IntelligenceError(413, "Image must be 4 MB or smaller");
        const image = Buffer.from(await file.arrayBuffer());
        const result = reader === "vision"
          ? await readPrescriptionHandwriting(image, { mimeType: file.type, provider })
          : await readPrescriptionImage(image);
        const text = result.text || "";
        const confidence = result.confidence ?? result.confidenceScore ?? null;
        const medications = result.medications || analyzePrescription(text);
        return Response.json({
          text,
          engine: result.engine,
          confidenceScore: confidence,
          confidenceMeaning: confidence === null ? null
            : "Mean OCR word confidence; not medication-field accuracy",
          criticalityFlag: true,
          imageQuality: result.imageQuality,
          extraction: {
            status: medications.length ? "review_required" : "unreadable",
            medicationCount: medications.length,
            handwritingAvailable: provider !== null,
          },
          warning: medications.length
            ? "Check the extracted names, doses and course details against the image before confirming. Missing instructions have been left blank."
            : "No medication instructions could be read reliably. Try a closer photo with even lighting, or use handwriting recognition when connected.",
          medications,
        });
      }
      return Response.json(
        { detail: "Intelligence endpoint not found" },
        { status: 404 },
      );
    } catch (error) {
      if (error instanceof z.ZodError)
        return Response.json(
          {
            detail: error.issues
              .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
              .join("; "),
          },
          { status: 422 },
        );
      if (error instanceof SyntaxError || error instanceof TypeError)
        return Response.json(
          { detail: "Invalid intelligence request" },
          { status: 400 },
        );
      if (error instanceof IntelligenceError || error instanceof PrescriptionOcrError || error instanceof PrescriptionVisionError)
        return Response.json(
          { detail: error.message },
          { status: error.status },
        );
      console.error("Local OCR failed:", error.name);
      return Response.json(
        {
          detail:
            "Prescription reading is unavailable. Enter the medication manually.",
        },
        { status: 503 },
      );
    }
  };
}

export const intelligenceRequest = createIntelligenceRequest();
