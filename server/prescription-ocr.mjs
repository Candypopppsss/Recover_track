import { createRequire } from "node:module";
import path from "node:path";
import sharp from "sharp";
import { createWorker, OEM, PSM } from "tesseract.js";
import { parsePrescription } from "./prescription-parser.mjs";

const require = createRequire(import.meta.url);
const workerPath = require.resolve("tesseract.js/src/worker-script/node/index.js");
const languagePath = require.resolve("@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz");
const MAX_PIXELS = 20_000_000;
const MAX_OUTPUT_PIXELS = 5_600_000;
const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
const MAX_ACTIVE_READS = 2;
let activeReads = 0;

export class PrescriptionOcrError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "PrescriptionOcrError";
    this.status = status;
  }
}

// A complete medication line matters more than a confidently read clinic header.
// This only ranks alternative readings of the same image; it never repairs text.
export function scoreOcrCandidate({ text = "", confidence = null } = {}) {
  let medicationLines = 0;
  let signals = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (/^(?:name|patient|address|age|date|doctor|dr\.?|clinic|hospital|medical|licen[cs]e|registration|phone|tel|bp|pulse)\b/i.test(line))
      continue;
    const strength = /\b\d+(?:\.\d+)?\s*(?:mcg|μg|ug|mg|ml|iu|units?)\b/i.test(line);
    const dose = /\b(?:\d+(?:\.\d+)?|\d+\s*\/\s*\d+)\s*(?:tab(?:let)?s?|cap(?:sule)?s?|drops?|puffs?|ml)\b/i.test(line);
    const frequency = /\b(?:OD|QD|BD|BID|TID|TDS|QID|HS|SOS|PRN|daily|morning|night|twice)\b|\b[012]\s*-\s*[012]\s*-\s*[012]\b/i.test(line);
    if (strength && /[a-z]{3}/i.test(line)) {
      medicationLines++;
      signals += 6;
    }
    if (dose) signals += 2;
    if (frequency) signals += 2;
    if (/\b\d{1,3}\s*(?:days?|weeks?)\b/i.test(line)) signals++;
  }
  const words = text.match(/\b[A-Za-z]{3,}\b/g)?.length || 0;
  // A stray OCR fragment can interrupt an instruction's continuation line.
  // Prefer fields the parser can actually associate with a medicine, rather
  // than unrelated frequency/duration words elsewhere on the page.
  const parsedFieldCount = parsePrescription(text).reduce((count, medication) =>
    count + [medication.name, medication.strength, medication.dose,
      medication.frequency, medication.durationDays].filter(Boolean).length, 0);
  return {
    score: signals + parsedFieldCount * 3 + Math.min(words, 15) * 0.05 + (confidence || 0) * 0.5,
    medicationLines,
  };
}

export function selectOcrCandidate(candidates) {
  if (!candidates.length) return null;
  return candidates.reduce((best, candidate) =>
    // Similar readings retain the earlier, less transformed original page.
    // Contrast enhancement must add material instruction evidence to replace it.
    scoreOcrCandidate(candidate).score > scoreOcrCandidate(best).score + 0.75
      ? candidate
      : best,
  );
}

/** Image-only preprocessing. No image, crop or recognized text is persisted. */
export async function preparePrescriptionImages(input) {
  if (!input?.length)
    throw new PrescriptionOcrError(400, "The uploaded file is empty");
  if (input.length > MAX_UPLOAD_BYTES)
    throw new PrescriptionOcrError(413, "Image must be 4 MB or smaller");
  let metadata;
  try {
    metadata = await sharp(input, { limitInputPixels: MAX_PIXELS, failOn: "error" }).metadata();
  } catch (error) {
    if (/pixel limit/i.test(error.message))
      throw new PrescriptionOcrError(413, "Image exceeds 20 megapixels; resize it before uploading");
    throw new PrescriptionOcrError(415, "The file is not a valid supported image");
  }
  if ((metadata.pages || 1) > 1)
    throw new PrescriptionOcrError(415, "Upload a single-page image, not an animated or multipage file");
  if (!["jpeg", "png", "webp", "tiff"].includes(metadata.format))
    throw new PrescriptionOcrError(415, "Upload a JPG, PNG, WebP, or TIFF image");
  if (!metadata.width || !metadata.height || metadata.width * metadata.height > MAX_PIXELS)
    throw new PrescriptionOcrError(413, "Image exceeds 20 megapixels; resize it before uploading");

  // Preserve an unsharpened, unnormalised reading: enhancement can distort thin
  // medicine-name glyphs or over-amplify a shadow even when most text improves.
  const original = await sharp(input, { limitInputPixels: MAX_PIXELS, failOn: "error" })
    .rotate().flatten({ background: "white" }).removeAlpha()
    .resize({ width: 2000, height: 2800, fit: "inside", withoutEnlargement: true })
    .png().toBuffer();

  // Enlarge small phone photos before recognition without allowing giant worker images.
  const oriented = await sharp(input, { limitInputPixels: MAX_PIXELS, failOn: "error" })
    .rotate().flatten({ background: "white" }).removeAlpha().toColourspace("srgb")
    .resize({ width: 1800, height: 2800, fit: "inside", withoutEnlargement: false })
    .raw().toBuffer({ resolveWithObject: true });
  const { width, height, channels } = oriented.info;
  if (width * height > MAX_OUTPUT_PIXELS)
    throw new PrescriptionOcrError(413, "Image is too large to recognize");
  const rawImage = () => sharp(oriented.data, { raw: { width, height, channels } });
  const full = await rawImage().grayscale().normalise({ lower: 1, upper: 99 })
    .sharpen({ sigma: 0.7 }).png().toBuffer();

  // Blue handwriting often disappears among grey paper, clinic headers and watermarks.
  // Isolate it only when enough genuinely blue pixels exist, never for a monochrome image.
  let bluePixels = 0;
  const mask = Buffer.alloc(width * height, 255);
  for (let pixel = 0; pixel < width * height; pixel++) {
    const offset = pixel * channels;
    const red = oriented.data[offset];
    const green = oriented.data[offset + 1];
    const blue = oriented.data[offset + 2];
    const excess = Math.min(blue - red, blue - green);
    if (excess > 12 && blue > red * 1.12 && blue > green * 1.08) {
      bluePixels++;
      mask[pixel] = Math.max(0, 200 - Math.min(200, excess * 6));
    }
  }
  const blueInkDetected = bluePixels >= Math.max(40, width * height * 0.0008);
  const variants = [
    { name: "original-page", image: original, mode: PSM.SINGLE_BLOCK },
    { name: "enhanced-page", image: full, mode: PSM.SINGLE_BLOCK },
  ];
  if (blueInkDetected) {
    const blue = await sharp(mask, { raw: { width, height, channels: 1 } })
      .median(3).sharpen({ sigma: 0.5 }).png().toBuffer();
    variants.push({ name: "blue-ink", image: blue, mode: PSM.SPARSE_TEXT });
  }
  // A separate layout pass can rescue medical rows underneath a dense printed header.
  const top = Math.floor(height * 0.2);
  const bottom = Math.floor(height * 0.94);
  const region = await sharp(full)
    .extract({ left: 0, top, width, height: Math.max(1, bottom - top) })
    .extend({ top: 20, bottom: 20, left: 20, right: 20, background: "white" })
    .png().toBuffer();
  variants.push({ name: "medication-region", image: region, mode: PSM.SPARSE_TEXT });
  return {
    variants, blueInkDetected, width, height,
    originalWidth: metadata.width, originalHeight: metadata.height,
  };
}

function meanConfidence(result) {
  const values = (result.tsv || "").split("\n").slice(1).flatMap((line) => {
    const columns = line.split("\t");
    const confidence = Number(columns[10]);
    return columns[11]?.trim() && Number.isFinite(confidence) && confidence >= 0
      ? [confidence]
      : [];
  });
  return values.length
    ? Math.round(values.reduce((sum, value) => sum + value, 0) / values.length * 10) / 1000
    : null;
}

/** Multiple bounded readings of one image; all candidates remain unconfirmed drafts. */
export async function readPrescriptionImage(input, { timeoutMs = 42_000 } = {}) {
  if (activeReads >= MAX_ACTIVE_READS)
    throw new PrescriptionOcrError(503, "Prescription reading is busy. Try again shortly.");
  activeReads++;
  const deadline = Date.now() + Math.max(1, Math.min(42_000, timeoutMs));
  let worker;
  let pendingWorker;
  let expired = false;
  let timer;
  const candidates = [];
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      expired = true;
      reject(new PrescriptionOcrError(504, "Reading took too long. Retake a closer, well-lit photo and try again."));
    }, Math.max(1, deadline - Date.now()));
    timer.unref();
  });
  const recognize = async () => {
    const prepared = await preparePrescriptionImages(input);
    if (expired) return;
    pendingWorker = createWorker("eng", OEM.LSTM_ONLY, {
      workerPath, langPath: path.dirname(languagePath), gzip: true,
      cacheMethod: "none", errorHandler: () => {},
    });
    worker = await pendingWorker;
    if (expired) return;
    for (const variant of prepared.variants) {
      if (expired) break;
      // Leave room for termination and the API response in a 60-second function.
      if (candidates.length && deadline - Date.now() < 7_000) break;
      await worker.setParameters({ tessedit_pageseg_mode: variant.mode, preserve_interword_spaces: "1", user_defined_dpi: "300" });
      if (expired) break;
      const { data } = await worker.recognize(variant.image, {}, { text: true, tsv: true });
      if (expired) break;
      const candidate = {
        text: (data.text || "").slice(0, 50_000),
        confidence: meanConfidence(data), pass: variant.name,
      };
      candidates.push(candidate);
      const quality = scoreOcrCandidate(candidate);
      // Clear printed inputs do not need extra worker passes.
      if (!prepared.blueInkDetected && quality.medicationLines >= 2 && candidate.confidence >= 0.82)
        break;
    }
    const selected = selectOcrCandidate(candidates) || { text: "", confidence: null, pass: "original-page" };
    return {
      text: selected.text,
      confidence: selected.confidence,
      engine: "tesseract.js",
      imageQuality: {
        blueInkDetected: prepared.blueInkDetected,
        passesAttempted: candidates.length,
        selectedPass: selected.pass,
        handwritingSupported: false,
        originalWidth: prepared.originalWidth,
        originalHeight: prepared.originalHeight,
      },
    };
  };
  try {
    return await Promise.race([recognize(), timeout]);
  } finally {
    clearTimeout(timer);
    expired = true;
    if (worker) await worker.terminate().catch(() => {});
    else if (pendingWorker)
      pendingWorker.then((created) => created.terminate(), () => {}).catch(() => {});
    activeReads--;
  }
}
