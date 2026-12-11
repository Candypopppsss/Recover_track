import { expect, test, type Page } from "@playwright/test";
import path from "node:path";

const image = path.resolve("tests/fixtures/prescription-test.png");
const candidate = {
  name: "MED-REVIEW-A", strength: "10 mg", dose: "1 tablet",
  frequency: "BID", instructions: "", times: [], durationDays: 5,
};

async function openScanner(page: Page, handwritingAvailable = false, provider = "Google Gemini") {
  await page.route("**/api/prescriptions/capabilities", (route) => route.fulfill({
    json: { handwritingAvailable, handwritingProvider: handwritingAvailable ? provider : null, builtin: "Tesseract.js" },
  }));
  await page.goto("/demo");
  await page.getByRole("button", { name: "Caregiver", exact: true }).click();
  await page.getByRole("button", { name: "Explore demo", exact: true }).click();
  await expect(page.getByText("Fictional patient data", { exact: false }).first()).toBeVisible();
  await page.getByRole("button", { name: "Add prescription", exact: true }).click();
  return page.getByRole("dialog");
}

test("scan review keeps missing details blank, accepts reminder preferences explicitly and resets review after edits", async ({ page }) => {
  await page.route("**/api/prescriptions/upload", (route) => route.fulfill({
    status: 201,
    json: { id: "review-fixture", filename: "prescription-test.png", engine: "tesseract.js", text: "Fictional source text", warning: "Draft", medications: [
      candidate,
      { ...candidate, name: "MED-REVIEW-B", frequency: "PRN", durationDays: null, scheduleSupported: false, scheduleWarnings: ["As-needed instructions cannot become a daily schedule."] },
    ] },
  }));
  const modal = await openScanner(page);
  await modal.getByLabel("Prescription image", { exact: true }).setInputFiles(image);
  const rows = modal.locator(".review-medication");
  await expect(rows).toHaveCount(2);
  await expect(rows.first().getByLabel("Dose time 1 for medication 1", { exact: true })).toHaveValue("");
  await expect(rows.nth(1).getByLabel("Duration in days", { exact: true })).toHaveValue("");
  await expect(modal.getByRole("button", { name: "Use daily reminder times", exact: true })).toHaveCount(1);
  await rows.first().getByRole("button", { name: "Use daily reminder times", exact: true }).click();
  await expect(rows.first().getByLabel("Dose time 1 for medication 1", { exact: true })).toHaveValue("08:00");
  await expect(rows.first().getByLabel("Dose time 2 for medication 1", { exact: true })).toHaveValue("20:00");
  await expect(rows.first().getByText("Reminder times chosen here.", { exact: false })).toBeVisible();
  await expect(modal.getByRole("button", { name: "Confirm & create schedule" })).toBeDisabled();
  await modal.getByRole("button", { name: "I checked all medication details", exact: true }).click();
  await expect(rows.first().locator(".review-confirmation").getByRole("checkbox")).toBeChecked();
  await expect(rows.nth(1).locator(".review-confirmation").getByRole("checkbox")).toBeChecked();
  await rows.first().getByLabel("Strength", { exact: true }).fill("12 mg");
  await expect(rows.first().locator(".review-confirmation").getByRole("checkbox")).not.toBeChecked();
  await expect(rows.nth(1).locator(".review-confirmation").getByRole("checkbox")).toBeChecked();
  await expect(modal.locator("details.raw-text")).not.toHaveAttribute("open", "");
  await modal.getByText("Compare with your prescription image", { exact: true }).click();
  const sourceImage = modal.getByRole("img", { name: "Your uploaded prescription for checking extracted details" });
  await expect(sourceImage).toBeVisible();
  await expect(sourceImage).toHaveAttribute("src", /^blob:/);
});

test("unreadable prescription has no invented medication or schedule action and can scan the same file again", async ({ page }) => {
  let scans = 0;
  await page.route("**/api/prescriptions/upload", (route) => route.fulfill({
    status: 201,
    json: { id: "retry-fixture", filename: "prescription-test.png", engine: "tesseract.js", text: "Unclear writing", warning: "Draft", medications: ++scans === 1 ? [] : [candidate] },
  }));
  const modal = await openScanner(page);
  const input = modal.getByLabel("Prescription image", { exact: true });
  await input.setInputFiles(image);
  await expect(modal.getByText("No medications read", { exact: true })).toBeVisible();
  await expect(modal.locator(".review-medication")).toHaveCount(0);
  await expect(modal.getByRole("button", { name: "Confirm & create schedule" })).toHaveCount(0);
  await expect(modal.getByRole("button", { name: "Try another image", exact: true })).toBeVisible();
  await input.setInputFiles(image);
  await expect(modal.locator(".review-medication")).toHaveCount(1);
  await expect(modal.getByLabel("Medication name", { exact: true })).toHaveValue("MED-REVIEW-A");
});

test("external handwriting extraction requires an explicit unchecked consent choice", async ({ page }) => {
  const bodies: string[] = [];
  await page.route("**/api/prescriptions/upload", (route) => {
    bodies.push(route.request().postDataBuffer()?.toString("utf8") || "");
    return route.fulfill({ status: 201, json: {
      id: "consent-fixture", filename: "prescription-test.png", engine: "test", text: "Fictional source", warning: "Draft", medications: [candidate],
    } });
  });
  const modal = await openScanner(page, true);
  const consent = modal.getByRole("checkbox", { name: /Use handwriting recognition/ });
  await expect(consent).not.toBeChecked();
  await modal.getByLabel("Prescription image", { exact: true }).setInputFiles(image);
  await expect(modal.locator(".review-medication")).toHaveCount(1);
  expect(bodies[0]).toContain('name="reader"\r\n\r\nbuiltin');
  expect(bodies[0]).not.toContain('name="externalProcessingConsent"');
  await consent.check();
  await modal.getByLabel("Prescription image", { exact: true }).setInputFiles(image);
  await expect.poll(() => bodies.length).toBe(2);
  expect(bodies[1]).toContain('name="reader"\r\n\r\nvision');
  expect(bodies[1]).toContain('name="externalProcessingConsent"\r\n\r\ntrue');
});

test("a failed Azure scan can retry the same file without external processing", async ({ page }) => {
  const bodies: string[] = [];
  await page.route("**/api/prescriptions/upload", (route) => {
    bodies.push(route.request().postDataBuffer()?.toString("utf8") || "");
    return route.fulfill({ status: 502, json: { error: "Reader unavailable" } });
  });
  const modal = await openScanner(page, true, "Microsoft Azure");
  const consent = modal.getByRole("checkbox", { name: /Microsoft Azure/ });
  await expect(consent).not.toBeChecked();
  await consent.check();
  await modal.getByLabel("Prescription image", { exact: true }).setInputFiles(image);
  await modal.getByRole("button", { name: "Retry with built-in reader" }).click();
  await expect.poll(() => bodies.length).toBe(2);
  expect(bodies[0]).toContain('name="externalProcessingProvider"\r\n\r\nMicrosoft Azure');
  expect(bodies[1]).toContain('name="reader"\r\n\r\nbuiltin');
  expect(bodies[1]).not.toContain('name="externalProcessingConsent"');
  expect(bodies[1]).toContain('filename="prescription-test.png"');
});
