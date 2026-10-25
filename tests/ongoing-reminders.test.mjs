import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createApp } from "../server/app.mjs";
import { addDays, dateInZone, localDateTimeToUTC } from "../server/scheduling.mjs";

const zone = "Asia/Kolkata";
const today = () => dateInZone(new Date(), zone);
const image = await readFile(new URL("./fixtures/prescription-test.png", import.meta.url));
const scanned = (changes = {}) => ({
  name: "MED-ONGOING-TEST", strength: "10 mg", dose: "1 tablet", frequency: "BID",
  instructions: "", times: ["08:00", "20:00"], durationDays: null,
  durationStatus: "not_written", uncertainFields: [],
  sourceText: "MED-ONGOING-TEST 10 mg 1 tablet BID at 08:00 and 20:00",
  ...changes,
});

async function setup(t, medicines = [scanned()]) {
  const directory = await mkdtemp(path.join(tmpdir(), "recovertrack-ongoing-"));
  const app = await createApp({
    dataDir: directory, memory: true, postgresUri: null, mongoUri: null,
    startWorker: false, serveStatic: false, test: true,
    intelligenceRequest: async (url) => url.endsWith("/ocr")
      ? Response.json({ engine: "fictional-ongoing-fixture", text: medicines.map(m => m.sourceText).join("\n"), medications: medicines })
      : Response.json({ score: null, level: "unavailable", explanation: [], experimental: true, modelVersion: "test" }),
  });
  t.after(async () => {
    await app.locals.close();
    await rm(directory, { recursive: true, force: true });
  });
  const owner = request.agent(app);
  await owner.post("/api/auth/register").send({
    name: "Fictional Reminder Caregiver", email: "ongoing-owner@example.test",
    password: "fictional-ongoing-passphrase-042", patientName: "Fictional Reminder Patient",
    surgery: "Fictional recovery", timeZone: zone,
  }).expect(201);
  const uploaded = await owner.post("/api/prescriptions/upload")
    .field("reader", "builtin")
    .attach("file", image, { filename: "fictional-reminders.png", contentType: "image/png" })
    .expect(201);
  const state = (await owner.get("/api/state").expect(200)).body;
  return { app, owner, draft: uploaded.body, household: state.patient.id };
}

const confirm = (owner, id, changes = {}) => owner.post(`/api/prescriptions/${id}/confirm`)
  .send({ mode: "automatic", reviewed: true, acceptNoEndDateReminders: true, ...changes });
const records = (app, household, kind = "dose") => app.locals.store.list(kind, household);

test("a verified prescription with no written end date creates reminders only after explicit acceptance", async (t) => {
  const { app, owner, draft, household } = await setup(t);
  assert.equal(draft.plan.ready, true);
  assert.equal(draft.plan.requiresNoEndDateAcceptance, true);
  assert.equal(draft.plan.medications[0].scheduleMode, "ongoing");
  assert.equal(draft.plan.medications[0].durationDays, null);
  await owner.post(`/api/prescriptions/${draft.id}/confirm`)
    .send({ mode: "automatic", reviewed: true }).expect(400);
  await confirm(owner, draft.id, { acceptNoEndDateReminders: false }).expect(400);
  await confirm(owner, draft.id, { reviewed: false }).expect(400);
  await confirm(owner, draft.id, { medications: [scanned({ durationDays: 90 })] }).expect(400);
  assert.equal((await records(app, household)).length, 0);
  const created = await confirm(owner, draft.id).expect(201);
  const medication = created.body.medications[0];
  assert.equal(medication.scheduleMode, "ongoing");
  assert.equal(medication.durationDays, null);
  assert.equal(medication.noEndDateConfirmed, true);
  assert.ok(medication.monitoringStartedAt);
  const doses = await records(app, household);
  assert.ok(doses.length > 0);
  assert.ok(doses.every(d => Date.parse(d.scheduledAt) >= Date.parse(medication.monitoringStartedAt)));
  assert.ok(doses.every(d => dateInZone(new Date(d.scheduledAt), zone) <= addDays(today(), 29)));
  const state = (await owner.get("/api/state").expect(200)).body;
  assert.ok(state.doses.every(d => dateInZone(new Date(d.scheduledAt), zone) < addDays(today(), 8)));
  await confirm(owner, draft.id).expect(409);
});

test("unreadable or unclassified missing duration cannot be relabeled as an ongoing reminder course", async (t) => {
  for (const durationStatus of [undefined, "unclear"]) {
    const { app, owner, draft, household } = await setup(t, [scanned({ durationStatus })]);
    assert.equal(draft.plan.ready, false);
    assert.ok(draft.plan.medications[0].missingFields.includes("durationDays"));
    await confirm(owner, draft.id).expect(400);
    assert.equal((await records(app, household)).length, 0);
    assert.equal((await records(app, household, "medication")).length, 0);
  }
});

test("a written duration marker contradicts a not-written classification and cannot create ongoing reminders", async (t) => {
  const { app, owner, draft, household } = await setup(t, [scanned({
    sourceText: "MED-ONGOING-TEST 10 mg 1 tablet BID at 08:00 and 20:00 for 5 days",
  })]);
  assert.equal(draft.plan.ready, false);
  await confirm(owner, draft.id).expect(400);
  assert.equal((await records(app, household)).length, 0);
});

test("manual ongoing reminders require a separate acceptance and never store an invented course duration", async (t) => {
  const { app, owner, household } = await setup(t);
  const body = {
    name: "MED-MANUAL-REMINDER", strength: "5 mg", dose: "1 tablet", frequency: "QD",
    instructions: "Fictional reminder test", times: ["08:00"], startDate: today(),
    scheduleMode: "ongoing", durationDays: null, color: "blue", reviewed: true,
  };
  await owner.post("/api/medications").send(body).expect(400);
  await owner.post("/api/medications").send({ ...body, noEndDateConfirmed: false }).expect(400);
  await owner.post("/api/medications").send({ ...body, durationDays: 30, noEndDateConfirmed: true }).expect(400);
  await owner.post("/api/medications").send({ ...body, scheduleMode: "fixed", noEndDateConfirmed: true }).expect(400);
  await owner.post("/api/medications").send({ ...body, startDate: addDays(today(), 90), noEndDateConfirmed: true }).expect(400);
  assert.equal((await records(app, household, "medication")).length, 0);
  const created = await owner.post("/api/medications").send({ ...body, noEndDateConfirmed: true }).expect(201);
  assert.equal(created.body.durationDays, null);
  assert.equal(created.body.scheduleMode, "ongoing");
  await owner.patch(`/api/medications/${created.body.id}`).send({ startDate: addDays(today(), 90), reviewed: true }).expect(400);
  await owner.patch(`/api/medications/${created.body.id}`).send({ startDate: addDays(today(), 85), reviewed: true }).expect(200);
  const future = await records(app, household);
  assert.ok(future.every(d => dateInZone(new Date(d.scheduledAt), zone) <= addDays(today(), 89)));
});

test("rolling reminder pages extend beyond the initial window without overwriting checked records", async (t) => {
  const { app, owner, draft, household } = await setup(t);
  const created = await confirm(owner, draft.id).expect(201);
  const medication = created.body.medications[0];
  const initial = await records(app, household);
  assert.ok(initial.length >= 2);
  const checked = initial.slice(0, 2).map((dose, index) => ({
    ...dose, status: index === 0 ? "taken" : "skipped",
    takenAt: new Date().toISOString(), note: "Fictional preserved check-in",
  }));
  for (const dose of checked) await app.locals.store.put("dose", dose.id, dose, household);
  await app.locals.store.put("medication", medication.id, {
    ...await app.locals.store.get("medication", medication.id), generatedThroughDate: addDays(today(), -1),
  }, household);
  await owner.get("/api/state").expect(200);
  for (const dose of checked) assert.deepEqual(await app.locals.store.get("dose", dose.id), dose);
  const from = addDays(today(), 45), to = addDays(today(), 51);
  const page = await owner.get("/api/doses").query({ from, to }).expect(200);
  assert.equal(page.body.doses.length, 14);
  assert.ok(page.body.doses.every(d => d.medicationId === medication.id && d.status === "upcoming"));
  const again = await owner.get("/api/doses").query({ from, to }).expect(200);
  assert.deepEqual(again.body.doses.map(d => d.id), page.body.doses.map(d => d.id));
  const all = await records(app, household);
  assert.equal(new Set(all.map(d => d.id)).size, all.length);
  for (const dose of checked) assert.deepEqual(await app.locals.store.get("dose", dose.id), dose);
  const finalPage = await owner.get("/api/doses").query({ from: addDays(today(), 83), to: addDays(today(), 89) }).expect(200);
  assert.equal(finalPage.body.doses.length, 14);
  const beyondHorizon = await owner.get("/api/doses").query({ from: addDays(today(), 90), to: addDays(today(), 96) }).expect(200);
  assert.deepEqual(beyondHorizon.body.doses, []);
  assert.ok((await records(app, household)).every(d => dateInZone(new Date(d.scheduledAt), zone) <= addDays(today(), 89)));
});

test("pause, resume and archive stop or restart future reminder generation without inventing missed history", async (t) => {
  const { app, owner, draft, household } = await setup(t);
  const created = await confirm(owner, draft.id).expect(201);
  const medication = created.body.medications[0];
  const query = { from: addDays(today(), 45), to: addDays(today(), 51) };
  await owner.patch(`/api/medications/${medication.id}`).send({ status: "paused" }).expect(200);
  assert.deepEqual((await owner.get("/api/doses").query(query).expect(200)).body.doses, []);
  assert.ok((await records(app, household)).every(d => Date.parse(d.scheduledAt) <= Date.now()));
  const resumed = await owner.patch(`/api/medications/${medication.id}`).send({ status: "active" }).expect(200);
  const page = (await owner.get("/api/doses").query(query).expect(200)).body.doses;
  assert.equal(page.length, 14);
  const all = await records(app, household);
  assert.ok(all.every(d => Date.parse(d.scheduledAt) >= Date.parse(resumed.body.monitoringStartedAt)));
  await owner.delete(`/api/medications/${medication.id}`).expect(200);
  assert.deepEqual((await owner.get("/api/doses").query(query).expect(200)).body.doses, []);
  assert.equal((await owner.get("/api/state").expect(200)).body.medications.length, 0);
});

test("automatic fixed courses do not fabricate missed doses from before monitoring began", async (t) => {
  const { app, owner, draft, household } = await setup(t, [scanned({
    durationDays: 3, durationStatus: "written", times: ["00:00", "23:59"],
    sourceText: "MED-ONGOING-TEST 10 mg 1 tablet BID at 00:00 and 23:59 for 3 days",
  })]);
  const created = await confirm(owner, draft.id).expect(201);
  const medication = created.body.medications[0];
  assert.equal(medication.scheduleMode, "fixed");
  assert.equal(medication.durationDays, 3);
  assert.ok(medication.monitoringStartedAt);
  const expected = Array.from({ length: 3 }, (_, day) => ["00:00", "23:59"]
    .map(time => localDateTimeToUTC(addDays(today(), day), time, zone)))
    .flat().filter(at => Date.parse(at) >= Date.parse(medication.monitoringStartedAt));
  const stored = (await records(app, household)).map(d => d.scheduledAt).sort();
  assert.deepEqual(stored, expected.sort());
  assert.ok(stored.every(at => Date.parse(at) >= Date.parse(medication.monitoringStartedAt)));
});

test("explicit fixed courses retain their written end date and complete future dose count", async (t) => {
  const { app, owner, draft, household } = await setup(t, [scanned({
    durationDays: 3, durationStatus: "written",
    sourceText: "MED-ONGOING-TEST 10 mg 1 tablet BID at 08:00 and 20:00 for 3 days",
  })]);
  const futureStart = addDays(today(), 1);
  const storedDraft = await app.locals.store.get("prescription", draft.id);
  storedDraft.plan.startDate = futureStart;
  for (const item of storedDraft.medications) item.startDate = futureStart;
  await app.locals.store.put("prescription", draft.id, storedDraft, household);
  const created = await confirm(owner, draft.id).expect(201);
  const medication = created.body.medications[0];
  assert.equal(medication.durationDays, 3);
  assert.equal(medication.startDate, futureStart);
  assert.equal(medication.scheduleMode, "fixed");
  const doses = await records(app, household);
  assert.equal(doses.length, 6);
  assert.ok(doses.every(d => dateInZone(new Date(d.scheduledAt), zone) <= addDays(futureStart, 2)));
  const after = await owner.get("/api/doses").query({ from: addDays(futureStart, 3), to: addDays(futureStart, 9) }).expect(200);
  assert.deepEqual(after.body.doses, []);
});

test("paused app processing permits record reads but cannot silently renew ongoing reminders", async (t) => {
  const { app, owner, draft, household } = await setup(t);
  const created = await confirm(owner, draft.id).expect(201);
  const medication = created.body.medications[0];
  const storedBefore = await app.locals.store.get("medication", medication.id);
  const dosesBefore = await records(app, household);
  await owner.patch("/api/consent").send({ app: false }).expect(200);
  const query = { from: addDays(today(), 45), to: addDays(today(), 51) };
  const pausedPage = await owner.get("/api/doses").query(query).expect(200);
  assert.deepEqual(pausedPage.body.doses, []);
  await owner.get("/api/state").expect(200);
  const storedPaused = await app.locals.store.get("medication", medication.id);
  assert.equal(storedPaused.generatedThroughDate, storedBefore.generatedThroughDate);
  assert.deepEqual(await records(app, household), dosesBefore);
  await owner.patch("/api/consent").send({ app: true }).expect(200);
  const resumedPage = await owner.get("/api/doses").query(query).expect(200);
  assert.equal(resumedPage.body.doses.length, 14);
  assert.ok(resumedPage.body.doses.every(d => d.medicationId === medication.id));
});
