import { setTimeout as delay } from "node:timers/promises";
import sharp from "sharp";
import { analyzePrescription } from "./prescription-parser.mjs";
import {
  limitedBody, PrescriptionVisionError, readPrescriptionVision, validateImage, visionConfigured,
} from "./prescription-vision.mjs";

const GOOGLE = "Google Gemini";
const AZURE = "Microsoft Azure";
const MODEL_PATH = "/documentintelligence/documentModels/prebuilt-read";
const API_VERSION = "2024-11-30";

function azureConfiguration(env) {
  const endpoint = URL.parse(env.AZURE_DOCUMENT_INTELLIGENCE_ENDPOINT?.trim() || "");
  const key = env.AZURE_DOCUMENT_INTELLIGENCE_KEY?.trim();
  if (!key || !endpoint || endpoint.protocol !== "https:" ||
      !/^[a-z0-9-]+\.cognitiveservices\.azure\.com$/.test(endpoint.hostname) ||
      endpoint.username || endpoint.password || endpoint.port || endpoint.search ||
      endpoint.hash || endpoint.pathname !== "/") return null;
  return { origin: endpoint.origin, key };
}

export function handwritingProvider(env = process.env) {
  if (azureConfiguration(env)) return AZURE;
  return visionConfigured(env) ? GOOGLE : null;
}

export function handwritingConsentMatches(provider, consent, disclosedProvider) {
  return consent === "true" &&
    (provider === disclosedProvider || (!disclosedProvider && provider === GOOGLE));
}

async function checkResponse(response, expectedStatus) {
  if (response.status === expectedStatus) return;
  await response.body?.cancel?.().catch(() => {});
  if ([401, 403].includes(response.status))
    throw new PrescriptionVisionError(503, "Azure rejected the handwriting connection. Check the private endpoint and key.");
  if (response.status === 429)
    throw new PrescriptionVisionError(503, "Azure handwriting recognition reached its quota. Try the built-in reader or retry later.");
  if (response.status === 404)
    throw new PrescriptionVisionError(503, "Azure handwriting recognition could not find the configured resource or model.");
  throw new PrescriptionVisionError(502, "Azure could not read this image. Try the built-in reader or upload a clearer image.");
}

export async function readPrescriptionHandwriting(buffer, {
  mimeType,
  provider,
  env = process.env,
  fetchImpl = fetch,
  pollIntervalMs = 1000,
  timeoutMs = 35_000,
} = {}) {
  if (provider === GOOGLE && handwritingProvider(env) === GOOGLE)
    return readPrescriptionVision(buffer, { mimeType, fetchImpl });
  const config = azureConfiguration(env);
  if (provider !== AZURE || !config)
    throw new PrescriptionVisionError(503, "Handwriting recognition is not connected. Use the built-in reader.");

  if (!["image/jpeg", "image/png", "image/webp"].includes(mimeType))
    throw new PrescriptionVisionError(415, "Handwriting reading supports JPG, PNG and WebP images.");
  if (!Buffer.isBuffer(buffer) || !buffer.length)
    throw new PrescriptionVisionError(400, "Choose a prescription image.");
  if (buffer.length > 4 * 1024 * 1024)
    throw new PrescriptionVisionError(413, "Image must be 4 MB or smaller.");
  await validateImage(buffer, mimeType);
  const image = mimeType === "image/webp" ? await sharp(buffer).jpeg({ quality: 90 }).toBuffer() : buffer;
  if (image.length > 4 * 1024 * 1024)
    throw new PrescriptionVisionError(413, "The converted image is over 4 MB. Resize it or upload a JPG.");
  const signal = AbortSignal.timeout(timeoutMs);
  const headers = { "Ocp-Apim-Subscription-Key": config.key };
  let resultUrl;
  try {
    const url = config.origin + MODEL_PATH + ":analyze?api-version=" + API_VERSION;
    const started = await fetchImpl(url, {
      method: "POST", headers: { ...headers, "Content-Type": "application/octet-stream" },
      body: image, redirect: "error", signal,
    });
    await checkResponse(started, 202);
    await started.body?.cancel?.().catch(() => {});
    const operation = URL.parse(started.headers.get("operation-location") || "");
    if (!operation || operation.origin !== config.origin || operation.username ||
        operation.password || operation.hash ||
        !operation.pathname.startsWith(MODEL_PATH + "/analyzeResults/") ||
        !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(operation.pathname.split("/").at(-1)))
      throw new PrescriptionVisionError(502, "Azure returned an invalid handwriting job. Try the built-in reader.");
    resultUrl = config.origin + MODEL_PATH + "/analyzeResults/" +
      operation.pathname.split("/").at(-1) + "?api-version=" + API_VERSION;
    for (;;) {
      await delay(pollIntervalMs, undefined, { signal });
      const response = await fetchImpl(resultUrl, { headers, redirect: "error", signal });
      await checkResponse(response, 200);
      const body = JSON.parse(await limitedBody(response, 1024 * 1024));
      if (body.status === "running" || body.status === "notStarted") continue;
      if (body.status !== "succeeded" || typeof body.analyzeResult?.content !== "string")
        throw new PrescriptionVisionError(502, "Azure could not complete the transcription. Try the built-in reader.");
      const text = body.analyzeResult.content.trim();
      if (text.length > 50_000)
        throw new PrescriptionVisionError(502, "The transcription is too long. Scan a smaller section.");
      const medications = analyzePrescription(text).map((medication) => ({
        ...medication,
        durationStatus: medication.durationDays === null ? "unclear" : medication.durationStatus,
        reviewRequired: true,
      }));
      return { text, medications, engine: "azure-document-intelligence", imageQuality: {
        handwritingAttempted: true, handwritingValidated: false,
      } };
    }
  } catch (error) {
    if (error instanceof PrescriptionVisionError) throw error;
    if (signal.aborted)
      throw new PrescriptionVisionError(504, "Azure handwriting recognition timed out. Try the built-in reader.");
    throw new PrescriptionVisionError(502, "Azure handwriting recognition is unavailable. Try the built-in reader.");
  } finally {
    // Request early removal once a job URL is known. Azure's retention window
    // still applies if the cleanup request fails or the job is in progress.
    if (resultUrl) {
      try {
        const cleanup = await fetchImpl(resultUrl, {
          method: "DELETE", headers, redirect: "error", signal: AbortSignal.timeout(2000),
        });
        await cleanup.body?.cancel?.();
      } catch { /* The prescription draft does not depend on cleanup success. */ }
    }
  }
}
