import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createApp } from "../server/app.mjs";
import { addDays, dateInZone } from "../server/scheduling.mjs";

const image = await readFile(new URL("./fixtures/prescription-test.png", import.meta.url));
const medicine = (changes = {}) => ({
  name: "MED-SCAN-A", strength: "10 mg", dose: "1 tablet", frequency: "BID",
  instructions: "", times: ["08:00", "20:00"], durationDays: 3,
  sourceText: "MED-SCAN-A 10 mg 1 tablet BID at 08:00 and 20:00 for 3 days", ...changes,
});

async function setup(t, medicines = [medicine()], uploadStatus = 201) {
  const directory = await mkdtemp(path.join(tmpdir(), "recovertrack-scan-confirm-"));
  const app = await createApp({
    dataDir: directory, postgresUri: null, mongoUri: null, startWorker: false, test: true,
    intelligenceRequest: async (url) => url.endsWith("/ocr")
      ? Response.json({ engine: "fictional-scan-fixture", text: medicines.map(m => m.sourceText).join("\n"), medications: medicines, criticalityFlag: true })
      : Response.json({ score: null, level: "unavailable", explanation: [], experimental: true, modelVersion: "test" }),
  });
  t.after(async () => {
    await app.locals.close();
    await rm(directory, { recursive: true, force: true });
  });
  const agent = request.agent(app);
  await register(agent, "scan-owner@example.test");
  const uploaded = await agent.post("/api/prescriptions/upload")
    .field("reader", "builtin")
    .attach("file", image, { filename: "fictional-scan.png", contentType: "image/png" })
    .expect(uploadStatus);
  if (uploadStatus === 201) {
    // Keep course-count assertions independent of the time this suite runs.
    // Activation-cutoff behavior is exercised by the ongoing-reminder suite.
    const stored = await app.locals.store.get("prescription", uploaded.body.id);
    const tomorrow = addDays(dateInZone(new Date(), "Asia/Kolkata"), 1);
    stored.plan.startDate = tomorrow;
    stored.medications.forEach(m => { m.startDate = tomorrow; });
    await app.locals.store.put("prescription", stored.id, stored, stored.householdId);
    uploaded.body.plan.startDate = tomorrow;
  }
  return { app, agent, draft: uploaded.body };
}

function register(agent, email) {
  return agent.post("/api/auth/register").send({
    name: "Fictional Scan Caregiver", email, password: "fictional-scan-passphrase-042",
    patientName: "Fictional Scan Patient", surgery: "Fictional recovery", timeZone: "Asia/Kolkata",
  }).expect(201);
}
const confirm = (agent, id, changes = {}) => agent.post(`/api/prescriptions/${id}/confirm`)
  .send({ mode: "automatic", reviewed: true, ...changes });

test("a complete scanned prescription creates its stored schedule without typed medication fields", async (t) => {
  const { agent, draft } = await setup(t);
  assert.equal(draft.plan.ready, true);
  assert.equal(draft.plan.requiresTimeAcceptance, false);
  assert.equal(draft.plan.medicationCount, 1);
  assert.equal(draft.plan.dailyDoseCount, 2);
  assert.equal(draft.plan.totalDoseCount, 6);
  assert.equal(draft.plan.timeZone, "Asia/Kolkata");
  assert.equal(draft.plan.medications[0].timeSource, "prescription");
  assert.equal((await agent.get("/api/state").expect(200)).body.medications.length, 0);
  const created = await confirm(agent, draft.id).expect(201);
  assert.equal(created.body.medications[0].name, "MED-SCAN-A");
  assert.deepEqual(created.body.medications[0].times, ["08:00", "20:00"]);
  const state = (await agent.get("/api/state").expect(200)).body;
  assert.equal(state.medications.length, 1);
  assert.equal(state.doses.length, 6);
});

test("large scans cannot silently leave medication rows out of the prepared plan", async (t) => {
  const {agent,draft}=await setup(t,Array.from({length:16},(_,i)=>medicine({name:`MED-SCAN-${i+1}`})),422);
  assert.match(draft.error,/more than 15 medications/);
  const state=(await agent.get("/api/state").expect(200)).body;
  assert.equal(state.medications.length,0);assert.equal(state.doses.length,0);assert.equal(state.prescriptions.length,0);
});

test("scans with more than six written clock times cannot silently omit doses", async (t) => {
  const times=["00:00","03:00","06:00","09:00","12:00","15:00","18:00","21:00"];
  const {agent}=await setup(t,[medicine({
    frequency:"",times,
    sourceText:`MED-SCAN-A 10 mg 1 tablet at ${times.join(" ")} for 3 days`,
  })],422);
  const state=(await agent.get("/api/state").expect(200)).body;
  assert.equal(state.prescriptions.length,0);
  assert.equal(state.medications.length,0);
  assert.equal(state.doses.length,0);
});

test("invalid, repeated or malformed written times fail before any partial course is stored", async (t) => {
  for(const times of [["08:00","28:00"],["08:00","08:00"],"08:00"]){
    const {agent}=await setup(t,[medicine({times})],422);
    const state=(await agent.get("/api/state").expect(200)).body;
    assert.equal(state.prescriptions.length,0);
    assert.equal(state.medications.length,0);
    assert.equal(state.doses.length,0);
  }
});

test("automatic confirmation requires explicit review and cannot confirm twice", async (t) => {
  const { agent, draft } = await setup(t);
  await confirm(agent, draft.id, { reviewed: false }).expect(400);
  await agent.post(`/api/prescriptions/${draft.id}/confirm`).send({ mode: "automatic" }).expect(400);
  assert.equal((await agent.get("/api/state").expect(200)).body.medications.length, 0);
  await confirm(agent, draft.id).expect(201);
  await confirm(agent, draft.id).expect(409);
  assert.equal((await agent.get("/api/state").expect(200)).body.doses.length, 6);
});

test("frequency-only scans keep source times blank and need explicit acceptance of proposed reminder times", async (t) => {
  const { agent, draft } = await setup(t, [medicine({ times: [], sourceText: "MED-SCAN-A 10 mg 1 tablet BID for 3 days" })]);
  assert.deepEqual(draft.medications[0].times, []);
  assert.equal(draft.plan.ready, true);
  assert.equal(draft.plan.requiresTimeAcceptance, true);
  assert.equal(draft.plan.medications[0].timeSource, "suggested");
  assert.deepEqual(draft.plan.medications[0].times, ["08:00", "20:00"]);
  await confirm(agent, draft.id).expect(400);
  await confirm(agent, draft.id, { acceptSuggestedTimes: false }).expect(400);
  assert.equal((await agent.get("/api/state").expect(200)).body.doses.length, 0);
  await confirm(agent, draft.id, { acceptSuggestedTimes: true }).expect(201);
  assert.deepEqual((await agent.get("/api/state").expect(200)).body.medications[0].times, ["08:00", "20:00"]);
});

test("missing course details block the entire automatic plan without guessing a duration", async (t) => {
  const { agent, draft } = await setup(t, [medicine(), medicine({ name: "MED-SCAN-B", durationDays: null, sourceText: "MED-SCAN-B 10 mg 1 tablet BID at 08:00 and 20:00" })]);
  assert.equal(draft.plan.ready, false);
  assert.ok(draft.plan.medications[1].missingFields.includes("durationDays"));
  await confirm(agent, draft.id, { acceptSuggestedTimes: true }).expect(400);
  const state = (await agent.get("/api/state").expect(200)).body;
  assert.equal(state.medications.length, 0);
  assert.equal(state.doses.length, 0);
  assert.equal(state.prescriptions[0].status, "draft");
});

test("PRN and non-daily scans never become automatic fixed daily schedules", async (t) => {
  for (const frequency of ["PRN", "QOD"]) {
    const { agent, draft } = await setup(t, [medicine({ frequency, sourceText: `MED-SCAN-A 10 mg 1 tablet ${frequency} at 08:00 and 20:00 for 3 days` })]);
    assert.equal(draft.plan.ready, false);
    assert.ok(draft.plan.medications[0].blockedReasons.length);
    await confirm(agent, draft.id, { acceptSuggestedTimes: true }).expect(400);
    assert.equal((await agent.get("/api/state").expect(200)).body.medications.length, 0);
  }
});

test("automatic confirmation rejects client medication overrides rather than trusting new values", async (t) => {
  const { agent, draft } = await setup(t);
  await confirm(agent, draft.id, { medications: [medicine({ name: "CLIENT-OVERRIDE", dose: "99 tablets" })] }).expect(400);
  assert.equal((await agent.get("/api/state").expect(200)).body.medications.length, 0);
});

test("a scan plan cannot be confirmed from a different household", async (t) => {
  const { app, agent, draft } = await setup(t);
  const outsider = request.agent(app);
  await register(outsider, "scan-outsider@example.test");
  await confirm(outsider, draft.id).expect(404);
  assert.equal((await agent.get("/api/state").expect(200)).body.medications.length, 0);
});

test("a timezone change after preview requires a fresh scan before confirming", async (t) => {
  const { app, agent, draft } = await setup(t);
  const before = (await agent.get("/api/state").expect(200)).body;
  const patient = await app.locals.store.get("patient", before.patient.id);
  await app.locals.store.put("patient", before.patient.id, {
    ...patient, timeZone: "America/New_York",
  }, before.patient.id);
  const rejected = await confirm(agent, draft.id).expect(409);
  assert.match(rejected.body.error, /timezone changed/i);
  const after = (await agent.get("/api/state").expect(200)).body;
  assert.equal(after.medications.length, 0);
  assert.equal(after.doses.length, 0);
  assert.equal(after.prescriptions[0].status, "draft");
});
