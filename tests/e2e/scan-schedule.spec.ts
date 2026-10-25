import { expect, test, type Page } from "@playwright/test";
import path from "node:path";

const image = path.resolve("tests/fixtures/prescription-test.png");
const medication = {
  candidateId: "00000000-0000-4000-8000-000000000011",
  name: "MED-SUMMARY-A", strength: "10 mg", dose: "1 tablet", frequency: "BID",
  instructions: "", times: ["08:00", "20:00"], durationDays: 3,
  durationStatus: "written", scheduleMode: "fixed",
  color: "purple", startDate: "2026-10-25", timeSource: "prescription",
  missingFields: [] as string[], blockedReasons: [] as string[], ready: true,
};
function extraction(changes: Record<string, unknown> = {}, itemChanges: Record<string, unknown> = {}) {
  const item = { ...medication, ...itemChanges };
  return {
    id: "scan-summary-fixture", filename: "fictional-prescription.png", text: "Fictional test source", engine: "test-fixture",
    warning: "Check the original prescription.", medications: [item],
    plan: {
      medications: [item], ready: true, requiresTimeAcceptance: false, missingFieldCount: 0,
      requiresNoEndDateAcceptance: false, reminderHorizonDays: 30,
      medicationCount: 1, dailyDoseCount: 2, totalDoseCount: 6,
      startDate: "2026-10-25", timeZone: "Asia/Kolkata", ...changes,
    },
  };
}
async function openScanner(page: Page) {
  await page.route("**/api/prescriptions/capabilities", route => route.fulfill({ json: { handwritingAvailable: false, handwritingProvider: null, builtin: "Tesseract.js" } }));
  await page.goto("/demo");
  await page.getByRole("button", { name: "Caregiver", exact: true }).click();
  await page.getByRole("button", { name: "Explore demo", exact: true }).click();
  await expect(page.getByText("Fictional patient data", { exact: false }).first()).toBeVisible();
  await page.getByRole("button", { name: "Add prescription", exact: true }).click();
  return page.getByRole("dialog");
}

test("a complete scan opens a read-only schedule and confirms without typing any medication details", async ({ page }) => {
  await page.route("**/api/prescriptions/upload", route => route.fulfill({ status: 201, json: extraction() }));
  const confirmed: Record<string, unknown>[] = [];
  await page.route("**/api/prescriptions/scan-summary-fixture/confirm", route => {
    confirmed.push(route.request().postDataJSON());
    return route.fulfill({ status: 201, json: { medications: [] } });
  });
  const modal = await openScanner(page);
  await modal.getByLabel("Prescription image", { exact: true }).setInputFiles(image);
  await expect(modal.locator(".prescription-plan")).toBeVisible();
  await expect(modal.getByRole("textbox")).toHaveCount(0);
  await expect(modal.getByText("MED-SUMMARY-A", { exact: true })).toBeVisible();
  await expect(modal.locator('time[datetime="08:00"]')).toBeVisible();
  const create = modal.getByRole("button", { name: "Confirm & create schedule", exact: true });
  await expect(create).toBeDisabled();
  expect(confirmed).toHaveLength(0);
  await modal.getByRole("checkbox", { name: "I checked this plan against the prescription", exact: true }).check();
  await create.click();
  await expect(modal).not.toBeVisible();
  expect(confirmed).toEqual([{ mode: "automatic", reviewed: true, acceptSuggestedTimes: false, acceptNoEndDateReminders: false }]);
  await expect(page).toHaveURL(/\/schedule$/);
  await expect(page.getByRole("heading", { name: "Medication schedule", level: 1, exact: true })).toBeVisible();
});

test("suggested reminder times need a separate explicit choice without requiring typed clock values", async ({ page }) => {
  await page.route("**/api/prescriptions/upload", route => route.fulfill({ status: 201, json: extraction({ requiresTimeAcceptance: true }, { timeSource: "suggested" }) }));
  let payload: Record<string, unknown> | undefined;
  await page.route("**/api/prescriptions/scan-summary-fixture/confirm", route => {
    payload = route.request().postDataJSON();
    return route.fulfill({ status: 201, json: { medications: [] } });
  });
  const modal = await openScanner(page);
  await modal.getByLabel("Prescription image", { exact: true }).setInputFiles(image);
  await expect(modal.getByRole("textbox")).toHaveCount(0);
  await modal.getByRole("checkbox", { name: "I checked this plan against the prescription", exact: true }).check();
  const create = modal.getByRole("button", { name: "Confirm & create schedule", exact: true });
  await expect(create).toBeDisabled();
  const acceptance = modal.getByRole("checkbox", { name: "Use these suggested reminder times", exact: true });
  await expect(acceptance).not.toBeChecked();
  await acceptance.check();
  await create.click();
  await expect(modal).not.toBeVisible();
  expect(payload).toEqual({ mode: "automatic", reviewed: true, acceptSuggestedTimes: true, acceptNoEndDateReminders: false });
});

test("a prescription with no written end date prepares ongoing reminders without inventing a course length or requiring typing", async ({ page }) => {
  const uploaded = extraction({
    requiresTimeAcceptance: true,
    requiresNoEndDateAcceptance: true,
    totalDoseCount: 60,
  }, {
    durationDays: null,
    durationStatus: "not_written",
    scheduleMode: "ongoing",
    reminderHorizonDays: 30,
    timeSource: "suggested",
  });
  await page.route("**/api/prescriptions/upload", route => route.fulfill({ status: 201, json: uploaded }));
  const confirmed: Record<string, unknown>[] = [];
  await page.route("**/api/prescriptions/scan-summary-fixture/confirm", route => {
    confirmed.push(route.request().postDataJSON());
    return route.fulfill({ status: 201, json: { medications: [] } });
  });
  const modal = await openScanner(page);
  await modal.getByLabel("Prescription image", { exact: true }).setInputFiles(image);
  await expect(modal.locator(".prescription-plan")).toBeVisible();
  await expect(modal.getByRole("textbox")).toHaveCount(0);
  await expect(modal.locator("input[type=number], input[type=date], input[type=time]")).toHaveCount(0);
  const course = modal.locator(".prescription-plan-details > div").filter({ hasText: /^Course/ });
  await expect(course.locator("dd")).toHaveText("No end date written");
  await expect(modal.getByText("Reminders continue until paused.", { exact: true })).toBeVisible();
  const ongoing = modal.getByRole("checkbox", { name: "Use ongoing reminders for prescriptions with no end date", exact: true });
  const suggested = modal.getByRole("checkbox", { name: "Use these suggested reminder times", exact: true });
  await expect(ongoing).not.toBeChecked();
  await expect(suggested).not.toBeChecked();
  const create = modal.getByRole("button", { name: "Confirm & create schedule", exact: true });
  await expect(create).toBeDisabled();
  await modal.getByRole("checkbox", { name: "I checked this plan against the prescription", exact: true }).check();
  await suggested.check();
  await expect(create).toBeDisabled();
  expect(confirmed).toEqual([]);
  await ongoing.check();
  await expect(create).toBeEnabled();
  await suggested.uncheck();
  await expect(create).toBeDisabled();
  await suggested.check();
  await ongoing.uncheck();
  await expect(create).toBeDisabled();
  await ongoing.check();
  await create.click();
  await expect(modal).not.toBeVisible();
  expect(confirmed).toEqual([{
    mode: "automatic", reviewed: true, acceptSuggestedTimes: true, acceptNoEndDateReminders: true,
  }]);
  expect(uploaded.medications[0].durationDays).toBeNull();
  await expect(page).toHaveURL(/\/schedule$/);
  await expect(page.getByRole("heading", { name: "Medication schedule", level: 1, exact: true })).toBeVisible();
});

for (const durationStatus of [undefined, "unclear"]) test(`${durationStatus ? "an unclear" : "a legacy unknown"} duration stays blocked and offers rescanning or optional editing`, async ({ page }) => {
  await page.route("**/api/prescriptions/upload", route => route.fulfill({ status: 201, json: extraction({ ready: false, missingFieldCount: 1 }, { ready: false, durationDays: 0, durationStatus, missingFields: ["durationDays"] }) }));
  let requests = 0;
  await page.route("**/api/prescriptions/scan-summary-fixture/confirm", route => {
    requests++;
    return route.fulfill({ status: 400, json: { error: "Duration is missing." } });
  });
  const modal = await openScanner(page);
  await modal.getByLabel("Prescription image", { exact: true }).setInputFiles(image);
  await expect(modal.locator(".prescription-plan")).toBeVisible();
  await expect(modal.getByRole("textbox")).toHaveCount(0);
  await expect(modal.getByRole("button", { name: "Confirm & create schedule", exact: true })).toBeDisabled();
  await expect(modal.getByRole("checkbox", { name: "Use ongoing reminders for prescriptions with no end date", exact: true })).toHaveCount(0);
  await expect(modal.getByRole("button", { name: /Scan another image|Try another image/ })).toBeVisible();
  await modal.getByRole("button", { name: "Edit details", exact: true }).click();
  await expect(modal.getByLabel("Duration in days", { exact: true })).toHaveValue("");
  expect(requests).toBe(0);
});

test("manual entry remains a separate optional route", async ({ page }) => {
  const modal = await openScanner(page);
  await modal.getByRole("button", { name: "Enter details manually", exact: true }).click();
  await expect(modal.getByLabel("Medication name", { exact: true })).toBeVisible();
  await expect(modal.getByLabel("Amount per dose", { exact: true })).toBeVisible();
  await expect(modal.getByLabel("Duration in days", { exact: true })).toHaveValue("");
  const noEndDate = modal.getByRole("checkbox", { name: "No written end date", exact: true });
  await expect(noEndDate).not.toBeChecked();
  await expect(modal.getByLabel("Duration in days", { exact: true })).toBeEnabled();
  await noEndDate.check();
  await expect(modal.getByLabel("Duration in days", { exact: true })).toBeDisabled();
  await expect(modal.getByLabel("Duration in days", { exact: true })).toHaveValue("");
  await noEndDate.uncheck();
  await expect(modal.getByLabel("Duration in days", { exact: true })).toBeEnabled();
  await expect(modal.getByLabel("Duration in days", { exact: true })).toHaveValue("");
});
