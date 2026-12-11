import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { handwritingConsentMatches, handwritingProvider, readPrescriptionHandwriting } from "../server/prescription-handwriting.mjs";

const image = await readFile(new URL("./fixtures/prescription-test.png", import.meta.url));
const endpoint = "https://recovertrack-test.cognitiveservices.azure.com";
const env = {
  AZURE_DOCUMENT_INTELLIGENCE_ENDPOINT: endpoint,
  AZURE_DOCUMENT_INTELLIGENCE_KEY: "fictional-key",
  GEMINI_API_KEY: "fictional-google-key",
};
const model = endpoint + "/documentintelligence/documentModels/prebuilt-read";
const job = model + "/analyzeResults/0e49604a-2d8e-4b15-b6b8-bb456e5d3e0a?api-version=2024-11-30";
const accepted = (operation = job) => new Response(null, {
  status: 202, headers: { "operation-location": operation },
});
const call = (fetchImpl, options = {}) => readPrescriptionHandwriting(image, {
  provider: "Microsoft Azure", env, mimeType: "image/png", pollIntervalMs: 1, fetchImpl, ...options,
});

test("Azure takes precedence only with a valid resource and requires Azure-specific consent", () => {
  assert.equal(handwritingProvider(env), "Microsoft Azure");
  assert.equal(handwritingProvider({ ...env, AZURE_DOCUMENT_INTELLIGENCE_ENDPOINT: "https://example.com" }), "Google Gemini");
  assert.equal(handwritingProvider({}), null);
  assert.equal(handwritingConsentMatches("Microsoft Azure", "true", "Google Gemini"), false);
  assert.equal(handwritingConsentMatches("Microsoft Azure", "true", null), false);
  assert.equal(handwritingConsentMatches("Microsoft Azure", "false", "Microsoft Azure"), false);
  assert.equal(handwritingConsentMatches("Microsoft Azure", "true", "Microsoft Azure"), true);
  assert.equal(handwritingConsentMatches("Google Gemini", "true", null), true);
});

test("Azure submits one image, polls the same resource, and deletes the completed job", async () => {
  const requests = [];
  const transcription = "MED-UP-A 10 mg 1 tablet BID";
  const result = await call(async (url, options) => {
    requests.push([options.method ?? "GET", url]);
    assert.equal(options.headers["Ocp-Apim-Subscription-Key"], "fictional-key");
    assert.equal(options.redirect, "error");
    if (options.method === "POST") {
      assert.equal(options.headers["Content-Type"], "application/octet-stream");
      assert.deepEqual(options.body, image);
      return accepted();
    }
    if (options.method === "DELETE") return new Response(null, { status: 204 });
    if (requests.length === 2) return Response.json({ status: "running" });
    return Response.json({ status: "succeeded", analyzeResult: { content: transcription } });
  });
  assert.deepEqual(requests, [
    ["POST", model + ":analyze?api-version=2024-11-30"], ["GET", job], ["GET", job], ["DELETE", job],
  ]);
  assert.equal(result.text, transcription);
  assert.equal(result.engine, "azure-document-intelligence");
  assert.equal(result.medications[0].reviewRequired, true);
  assert.equal(result.medications[0].durationStatus, "unclear");
  assert.equal(result.medications[0].durationDays, null);
});

test("Azure refuses a cross-origin operation URL and rejects auth and quota failures without failing over", async () => {
  let requests = 0;
  await assert.rejects(call(async () => {
    requests++;
    return accepted("https://other-resource.cognitiveservices.azure.com/documentintelligence/documentModels/prebuilt-read/analyzeResults/0e49604a-2d8e-4b15-b6b8-bb456e5d3e0a");
  }), { status: 502, message: /invalid handwriting job/ });
  assert.equal(requests, 1);
  for (const [status, message] of [[401, /rejected/], [429, /quota/]]) {
    requests = 0;
    await assert.rejects(call(async () => {
      requests++;
      return new Response("private provider response", { status });
    }), { status: 503, message });
    assert.equal(requests, 1);
  }
});

test("Azure bounds jobs that remain pending and still requests cleanup", async () => {
  let cleaned = false;
  await assert.rejects(call(async (_url, options) => {
    if (options.method === "POST") return accepted();
    if (options.method === "DELETE") {
      cleaned = true;
      return new Response(null, { status: 204 });
    }
    return Response.json({ status: "running" });
  }, { timeoutMs: 20 }), { status: 504 });
  assert.equal(cleaned, true);
});
