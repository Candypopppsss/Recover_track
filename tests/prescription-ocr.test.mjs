import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import sharp from "sharp";
import { preparePrescriptionImages, scoreOcrCandidate, selectOcrCandidate, readPrescriptionImage } from "../server/prescription-ocr.mjs";

test("OCR ranking prefers medication evidence to a confident clinic header without repairing text", () => {
  const header = { text: "EXAMPLE MEDICAL CENTRE\nNAME TEST PERSON\nADDRESS EXAMPLE STREET", confidence: 0.99, pass: "header" };
  const medication = { text: "MED-A 10 mg 1 tablet BID for 5 days", confidence: 0.55, pass: "body" };
  assert.ok(scoreOcrCandidate(medication).score > scoreOcrCandidate(header).score);
  assert.equal(selectOcrCandidate([header, medication]), medication);
  assert.equal(selectOcrCandidate([]), null);
  assert.equal(medication.text, "MED-A 10 mg 1 tablet BID for 5 days");
  const interrupted = { text: "X MED-A 10 mg 1 tablet\nnoise\nNy Evening | 5 days", confidence: 0.9 };
  const continuous = { text: "MED-A 10 mg 1 tablet\nEvening | 5 days", confidence: 0.65 };
  assert.equal(selectOcrCandidate([interrupted, continuous]), continuous,
    "prefer instructions associated with a medicine over disconnected words");
});

test("monochrome prescriptions preserve a full-page reading and receive a separate body layout", async () => {
  const bytes = await readFile(new URL("./fixtures/prescription-test.png", import.meta.url));
  const prepared = await preparePrescriptionImages(bytes);
  assert.equal(prepared.blueInkDetected, false);
  assert.deepEqual(prepared.variants.map((v) => v.name), ["original-page", "enhanced-page", "medication-region"]);
  assert.ok(prepared.width * prepared.height <= 5_600_000);
  assert.ok((await sharp(prepared.variants[1].image).metadata()).width >= 1000);
});

test("blue-ink preprocessing isolates coloured writing without adding recognition results", async () => {
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="500" height="700"><rect width="500" height="700" fill="#ddd"/><rect x="40" y="80" width="350" height="20" fill="black"/><path d="M50 300 L400 350 L80 400" fill="none" stroke="#1441bc" stroke-width="8"/></svg>');
  const bytes = await sharp(svg).png().toBuffer();
  const prepared = await preparePrescriptionImages(bytes);
  assert.equal(prepared.blueInkDetected, true);
  assert.deepEqual(prepared.variants.map((v) => v.name), ["original-page", "enhanced-page", "blue-ink", "medication-region"]);
  const ink = await sharp(prepared.variants[2].image).grayscale().raw().toBuffer({ resolveWithObject: true });
  const scale = ink.info.width / 500;
  const headerPixel = ink.data[Math.floor(90 * scale) * ink.info.width + Math.floor(80 * scale)];
  const inkPixel = ink.data[Math.floor(325 * scale) * ink.info.width + Math.floor(225 * scale)];
  assert.ok(headerPixel > 240, "black printed header becomes white in the blue-only pass");
  assert.ok(inkPixel < 150, "blue writing remains visible");
});

test("OCR preprocessing rejects malformed images instead of guessing", async () => {
  await assert.rejects(preparePrescriptionImages(Buffer.alloc(0)), { status: 400 });
  await assert.rejects(preparePrescriptionImages(Buffer.alloc(4 * 1024 * 1024 + 1)), { status: 413 });
  await assert.rejects(preparePrescriptionImages(Buffer.from("not an image")), { status: 415 });
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"/>');
  await assert.rejects(preparePrescriptionImages(svg), { status: 415 });
});

test("an exhausted OCR deadline rejects promptly before creating a recognition worker", { timeout: 5_000 }, async () => {
  const bytes = await readFile(new URL("./fixtures/prescription-test.png", import.meta.url));
  await assert.rejects(readPrescriptionImage(bytes, { timeoutMs: 1 }), { status: 504 });
});

test("multi-pass OCR reads a real fictional printed card with a bounded result", { timeout: 55_000 }, async () => {
  const bytes = await readFile(new URL("./fixtures/prescription-test.png", import.meta.url));
  const result = await readPrescriptionImage(bytes);
  assert.equal(result.engine, "tesseract.js");
  assert.match(result.text, /MED-A/);
  assert.match(result.text, /MED-B/);
  assert.ok(result.confidence > 0 && result.confidence <= 1);
  assert.ok(result.imageQuality.passesAttempted >= 1 && result.imageQuality.passesAttempted <= 4);
  assert.equal(result.imageQuality.handwritingSupported, false);
});
