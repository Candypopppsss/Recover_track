import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createApp } from "../server/app.mjs";
import { addDays, dateInZone } from "../server/scheduling.mjs";

const image = await readFile(new URL("./fixtures/prescription-test.png", import.meta.url));
const candidate = (changes = {}) => ({
  name: "MED-UP-A", strength: "10 mg", dose: "1 tablet", frequency: "BID",
  instructions: "", times: [], durationDays: 3,
  sourceText: "MED-UP-A 10 mg 1 tablet BID for 3 days", ...changes,
});
const confirmed = (changes = {}) => ({
  ...candidate(), startDate: addDays(dateInZone(new Date(), "Asia/Kolkata"), 1),
  times: ["08:00", "20:00"], color: "green", reviewed: true, ...changes,
});

async function setup(t, initialCandidates = [candidate()], engine = "fictional-integration-fixture") {
  const dir = await mkdtemp(path.join(tmpdir(), "recovertrack-upload-"));
  let candidates = initialCandidates;
  const ocrCalls = [];
  const app = await createApp({
    dataDir: dir, postgresUri: null, mongoUri: null, startWorker: false, test: true,
    intelligenceRequest: async (url, options = {}) => {
      if (url.endsWith("/ocr")) {
        ocrCalls.push({ reader: options.body.get("reader"), consent: options.body.get("externalProcessingConsent") });
        return Response.json({
          engine, text: candidates.map((med) => med.sourceText || "").join("\n"),
          criticalityFlag: true, confidenceScore: 0.8, medications: candidates,
        });
      }
      return Response.json({ score: null, level: "unavailable", explanation: [], experimental: true, modelVersion: "test" });
    },
  });
  t.after(async () => {
    await app.locals.close();
    await rm(dir, { recursive: true, force: true });
  });
  const agent = request.agent(app);
  await agent.post("/api/auth/register").send({
    name: "Fictional Caregiver", email: "upload-check@example.test", password: "fictional-upload-check-042",
    patientName: "Fictional Patient", surgery: "Fictional recovery", timeZone: "Asia/Kolkata",
  }).expect(201);
  return { app, agent, ocrCalls, setCandidates(value) { candidates = value; } };
}

function upload(agent, fields = {}) {
  let operation = agent.post("/api/prescriptions/upload");
  for (const [key, value] of Object.entries(fields)) operation = operation.field(key, value);
  return operation.attach("file", image, { filename: "fictional-prescription.png", contentType: "image/png" });
}

test("prescription reader capabilities require an authenticated caregiver", async (t) => {
  const { app, agent } = await setup(t);
  await request(app).get("/api/prescriptions/capabilities").expect(401);
  const capabilities = await agent.get("/api/prescriptions/capabilities").expect(200);
  assert.equal(typeof capabilities.body.handwritingAvailable, "boolean");
  assert.equal(capabilities.body.builtin, "Tesseract.js");
  const patient = request.agent(app);
  await patient.post("/api/auth/demo").send({ role: "patient" }).expect(201);
  await patient.get("/api/prescriptions/capabilities").expect(403);
});

test("native OCR uses evidence-aware parsing for a legible prescription with no written end date", async (t) => {
  const { agent } = await setup(t, [candidate({ durationDays: null, sourceText: "MED-UP-A 10 mg 1 tablet BID" })], "tesseract");
  const uploaded = await upload(agent).expect(201);
  assert.equal(uploaded.body.medications[0].durationStatus, "not_written");
  assert.equal(uploaded.body.plan.ready, true);
  assert.equal(uploaded.body.plan.requiresNoEndDateAcceptance, true);
  assert.equal(uploaded.body.plan.medications[0].durationDays, null);
  assert.equal((await agent.get("/api/state").expect(200)).body.doses.length, 0);
});

test("invalid readers and unconsented or unconfigured external reading are rejected before OCR", async (t) => {
  const previous = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  t.after(() => {
    if (previous === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previous;
  });
  const { agent, ocrCalls } = await setup(t);
  await upload(agent, { reader: "unsupported" }).expect(400);
  await upload(agent, { reader: "vision" }).expect(400);
  await upload(agent, { reader: "vision", externalProcessingConsent: "false" }).expect(400);
  await upload(agent, { reader: "vision", externalProcessingConsent: "true" }).expect(503);
  assert.equal(ocrCalls.length, 0);
  assert.equal((await agent.get("/api/state").expect(200)).body.prescriptions.length, 0);
});

test("Azure capability rejects stale Google consent before contacting a provider", async (t) => {
  const endpoint = "AZURE_DOCUMENT_INTELLIGENCE_ENDPOINT";
  const key = "AZURE_DOCUMENT_INTELLIGENCE_KEY";
  const previous = { [endpoint]: process.env[endpoint], [key]: process.env[key] };
  process.env[endpoint] = "https://recovertrack-test.cognitiveservices.azure.com";
  process.env[key] = "fictional-test-key";
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const { agent, ocrCalls } = await setup(t);
  const capabilities = await agent.get("/api/prescriptions/capabilities").expect(200);
  assert.equal(capabilities.body.handwritingProvider, "Microsoft Azure");
  await upload(agent, { reader: "vision", externalProcessingConsent: "true" }).expect(400);
  await upload(agent, {
    reader: "vision", externalProcessingConsent: "true", externalProcessingProvider: "Google Gemini",
  }).expect(400);
  assert.equal(ocrCalls.length, 0);
  assert.equal((await agent.get("/api/state").expect(200)).body.prescriptions.length, 0);
});

test("upload preserves extraction provenance and marks missing course length without inventing a duration", async (t) => {
  const { agent, ocrCalls } = await setup(t, [candidate({ durationDays: null, dose: "", sourceText: "MED-UP-A 10 mg BID" })]);
  const result = await upload(agent).expect(201);
  const medication = result.body.medications[0];
  assert.equal(result.body.status, "draft");
  assert.equal(medication.name, "MED-UP-A");
  assert.equal(medication.frequency, "BID");
  assert.equal(medication.dose, "");
  assert.equal(medication.durationDays, 0);
  assert.deepEqual(medication.times, []);
  assert.equal(medication.sourceText, "MED-UP-A 10 mg BID");
  assert.equal(medication.reviewRequired, true);
  assert.ok(medication.missingFields.includes("durationDays"));
  assert.ok(medication.missingFields.includes("dose"));
  assert.ok(medication.missingFields.includes("times"));
  assert.deepEqual(ocrCalls, [{ reader: "builtin", consent: null }]);
  assert.equal((await agent.get("/api/state").expect(200)).body.medications.length, 0);
});

test("as-needed and alternate-day prescription sources cannot become fixed daily schedules by overriding frequency", async (t) => {
  const { agent, setCandidates } = await setup(t);
  for (const frequency of ["PRN", "QOD"]) {
    setCandidates([candidate({ frequency, sourceText: `MED-UP-A 10 mg 1 tablet ${frequency} for 3 days` })]);
    const uploaded = await upload(agent).expect(201);
    assert.equal(uploaded.body.medications[0].scheduleSupported, false);
    assert.ok(uploaded.body.medications[0].scheduleWarnings.length > 0);
    await agent.post(`/api/prescriptions/${uploaded.body.id}/confirm`)
      .send({ medications: [confirmed({ frequency: "BID" })] }).expect(400);
    const state = (await agent.get("/api/state").expect(200)).body;
    assert.equal(state.medications.length, 0);
    assert.equal(state.doses.length, 0);
    assert.equal(state.prescriptions.find((p) => p.id === uploaded.body.id).status, "draft");
  }
});

test("reviewed BID prescription creates two explicit daily doses and retains the recorded frequency", async (t) => {
  const { agent } = await setup(t);
  const uploaded = await upload(agent).expect(201);
  await agent.post(`/api/prescriptions/${uploaded.body.id}/confirm`)
    .send({ medications: [confirmed({ reviewed: false })] }).expect(400);
  const result = await agent.post(`/api/prescriptions/${uploaded.body.id}/confirm`)
    .send({ medications: [confirmed()] }).expect(201);
  assert.equal(result.body.medications[0].frequency, "BID");
  assert.deepEqual(result.body.medications[0].times, ["08:00", "20:00"]);
  const state = (await agent.get("/api/state").expect(200)).body;
  assert.equal(state.medications.length, 1);
  assert.equal(state.doses.length, 6);
  assert.equal(state.prescriptions.find((p) => p.id === uploaded.body.id).status, "confirmed");
});

test("frequency and clock-time count mismatch rejects the entire prescription before any medication is stored", async (t) => {
  const { agent } = await setup(t, [candidate(), candidate({ name: "MED-UP-B", frequency: "TID", sourceText: "MED-UP-B 10 mg 1 tablet TID for 3 days" })]);
  const uploaded = await upload(agent).expect(201);
  const rejected = await agent.post(`/api/prescriptions/${uploaded.body.id}/confirm`)
    .send({ medications: [confirmed(), confirmed({ name: "MED-UP-B", frequency: "TID" })] }).expect(400);
  assert.match(rejected.body.error, /number.*clock times.*frequency/i);
  const state = (await agent.get("/api/state").expect(200)).body;
  assert.equal(state.medications.length, 0);
  assert.equal(state.doses.length, 0);
  assert.equal(state.prescriptions[0].status, "draft");
});

test("renaming an as-needed medication cannot detach its source restriction with or without its candidate ID", async (t) => {
  const { agent } = await setup(t, [candidate({ frequency: "PRN", sourceText: "MED-UP-A 10 mg 1 tablet PRN for 3 days" })]);
  const uploaded = await upload(agent).expect(201);
  const candidateId = uploaded.body.medications[0].candidateId;
  assert.equal(typeof candidateId, "string");
  for (const linkage of [{ candidateId }, {}]) {
    await agent.post(`/api/prescriptions/${uploaded.body.id}/confirm`)
      .send({ medications: [confirmed({ name: "MED-UP-CORRECTED", frequency: "BID", ...linkage })] })
      .expect(400);
  }
  const state = (await agent.get("/api/state").expect(200)).body;
  assert.equal(state.medications.length, 0);
  assert.equal(state.doses.length, 0);
  assert.equal(state.prescriptions[0].status, "draft");
});

test("an unknown candidate ID cannot confirm an extraction even when the medication name matches", async (t) => {
  const { agent } = await setup(t);
  const uploaded = await upload(agent).expect(201);
  const rejected = await agent.post(`/api/prescriptions/${uploaded.body.id}/confirm`)
    .send({ medications: [confirmed({ candidateId: "00000000-0000-4000-8000-000000000001" })] }).expect(400);
  assert.match(rejected.body.error, /no longer belongs/i);
  const state = (await agent.get("/api/state").expect(200)).body;
  assert.equal(state.medications.length, 0);
  assert.equal(state.doses.length, 0);
});

test("a reviewed medication name correction retains the BID source through its stable candidate ID", async (t) => {
  const { agent } = await setup(t);
  const uploaded = await upload(agent).expect(201);
  const candidateId = uploaded.body.medications[0].candidateId;
  const result = await agent.post(`/api/prescriptions/${uploaded.body.id}/confirm`)
    .send({ medications: [confirmed({ name: "MED-UP-CORRECTED", candidateId, frequency: "" })] }).expect(201);
  assert.equal(result.body.medications[0].name, "MED-UP-CORRECTED");
  assert.equal(result.body.medications[0].frequency, "BID");
  assert.equal((await agent.get("/api/state").expect(200)).body.doses.length, 6);
});
