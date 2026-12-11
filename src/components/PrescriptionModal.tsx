import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import {
  Check,
  FileImage,
  ImageUp,
  Info,
  Plus,
  ScanLine,
  Trash2,
  Upload,
  X,
  PencilLine,
  CalendarDays,
  Clock3,
} from "lucide-react";
import { api, post, patch } from "../api";
import { dateInZone, todayInZone, useApp } from "../context";
import type { Color, Medication } from "../types";
import { Modal, Spinner } from "./ui";
import {
  dailyReminderSuggestion,
  frequencyLabel,
  missingPrescriptionFields,
} from "../prescription-review";
import "../prescription-review.css";
interface Draft {
  candidateId?: string;
  name: string;
  strength: string;
  dose: string;
  instructions: string;
  times: string[];
  startDate: string;
  durationDays: number | string | null;
  scheduleMode: "fixed" | "ongoing";
  noEndDateConfirmed: boolean;
  color: Color;
  reviewed: boolean;
  frequency?: string;
  timeSource?: "prescription" | "chosen";
  scheduleWarnings?: string[];
  scheduleSupported?: boolean;
  sourceText?: string;
}
interface UploadResult {
  id: string;
  filename: string;
  text: string;
  engine: string;
  warning: string;
  medications: Partial<Draft>[];
  criticalityFlag?: boolean;
  confidenceScore?: number | null;
  plan?: ScanPlan;
}
interface PlanMedication {
  candidateId?: string;
  name: string;
  strength: string;
  dose: string;
  instructions: string;
  frequency: string;
  color: Color;
  startDate: string;
  durationDays: number | null;
  scheduleMode: "fixed" | "ongoing";
  times: string[];
  timeSource: "prescription" | "suggested" | "missing";
  missingFields: string[];
  blockedReasons: string[];
  ready: boolean;
}
interface ScanPlan {
  medications: PlanMedication[];
  ready: boolean;
  requiresTimeAcceptance: boolean;
  requiresNoEndDateAcceptance: boolean;
  reminderHorizonDays: number;
  missingFieldCount: number;
  medicationCount: number;
  dailyDoseCount: number;
  totalDoseCount: number;
  startDate: string;
  timeZone: string;
}
function planDate(value: string) {
  const date = new Date(`${value}T12:00:00Z`);
  return Number.isFinite(date.getTime())
    ? new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(date)
    : value;
}
function clockLabel(value: string) {
  const [hour, minute] = value.split(":").map(Number);
  return `${hour % 12 || 12}:${String(minute).padStart(2, "0")} ${hour < 12 ? "AM" : "PM"}`;
}
const fieldName: Record<string, string> = {
  name: "medication name", strength: "strength", dose: "amount per dose",
  times: "dose times", durationDays: "course duration", startDate: "start date",
};
export default function PrescriptionModal({
  onClose,
  medication,
}: {
  onClose: () => void;
  medication?: Medication;
}) {
  const { state, refresh, notify } = useApp();
  const navigate = useNavigate();
  const today = todayInZone(state.patient.timeZone);
  const blank = (): Draft => ({
    name: "",
    strength: "",
    dose: "",
    instructions: "",
    times: [""],
    startDate: today,
    durationDays: "",
    scheduleMode: "fixed",
    noEndDateConfirmed: false,
    color: "purple",
    reviewed: false,
  });
  const [mode, setMode] = useState<"upload" | "preview" | "manual">(
    medication ? "manual" : "upload",
  );
  const [drafts, setDrafts] = useState<Draft[]>(
    medication ? [{ ...blank(), ...medication, durationDays: medication.durationDays ?? "", scheduleMode: "fixed", noEndDateConfirmed: false, reviewed: false }] : [blank()],
  );
  const [upload, setUpload] = useState<UploadResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [drag, setDrag] = useState(false);
  const [preview, setPreview] = useState<string | null>(null);
  const [handwritingProvider, setHandwritingProvider] = useState<string | null>(null);
  const [failedHandwritingFile, setFailedHandwritingFile] = useState<File | null>(null);
  const [useHandwriting, setUseHandwriting] = useState(false);
  const [planReviewed, setPlanReviewed] = useState(false);
  const [acceptedSuggestedTimes, setAcceptedSuggestedTimes] = useState(false);
  const [acceptedNoEndDateReminders, setAcceptedNoEndDateReminders] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const uploadRequest = useRef<AbortController | null>(null);
  const previewUrl = useRef<string | null>(null);
  useEffect(() => () => {
    uploadRequest.current?.abort();
    if (previewUrl.current) URL.revokeObjectURL(previewUrl.current);
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    api<{ handwritingAvailable: boolean; handwritingProvider: string | null }>("/prescriptions/capabilities", {signal: controller.signal})
      .then((result) => {
        if (!controller.signal.aborted)
          setHandwritingProvider(result.handwritingAvailable === true ? result.handwritingProvider : null);
      })
      .catch(() => { /* Built-in OCR remains available without a provider. */ });
    return () => controller.abort();
  }, []);
  const hasDrafts = drafts.length > 0;
  const hasUnsupportedSchedule = drafts.some((draft) => draft.scheduleSupported === false);
  const plan = upload?.plan;
  const canCreatePlan = !!plan?.ready && planReviewed &&
    (!plan.requiresTimeAcceptance || acceptedSuggestedTimes) &&
    (!plan.requiresNoEndDateAcceptance || acceptedNoEndDateReminders);
  function resetPlanAcceptance() {
    setPlanReviewed(false);
    setAcceptedSuggestedTimes(false);
    setAcceptedNoEndDateReminders(false);
  }
  function resetDraftAcceptance() {
    setDrafts((items) => items.map((item) => ({
      ...item, reviewed: false, noEndDateConfirmed: false,
      ...(item.scheduleMode === "ongoing" ? { scheduleMode: "fixed" as const, durationDays: "" } : {}),
    })));
  }
  function update(
    index: number,
    field: keyof Draft,
    value: Draft[keyof Draft],
  ) {
    resetPlanAcceptance();
    setDrafts((items) =>
      items.map((item, i) =>
        i === index
          ? {
              ...item,
              [field]: value,
              ...(field === "times" ? { timeSource: "chosen" as const } : {}),
              ...(field !== "reviewed" ? { reviewed: false } : {}),
            }
          : item,
      ),
    );
  }
  function chooseNoEndDate(index: number, checked: boolean) {
    resetPlanAcceptance();
    setDrafts((items) => items.map((item, i) => i === index ? {
      ...item,
      scheduleMode: checked ? "ongoing" : "fixed",
      durationDays: checked ? null : "",
      noEndDateConfirmed: checked,
      reviewed: false,
    } : item));
  }
  async function readFile(file?: File, forceBuiltin = false) {
    if (!file) return;
    setError("");
    setFailedHandwritingFile(null);
    if (!["image/png", "image/jpeg", "image/webp"].includes(file.type)) {
      setError(
        "Please choose a JPG, PNG, or WebP image. PDF and HEIC are not supported.",
      );
      return;
    }
    if (file.size > 4 * 1024 * 1024) {
      setError("Upload an image of 4 MB or less.");
      return;
    }
    uploadRequest.current?.abort();
    const controller = new AbortController();
    uploadRequest.current = controller;
    if (previewUrl.current) URL.revokeObjectURL(previewUrl.current);
    previewUrl.current = URL.createObjectURL(file);
    setPreview(previewUrl.current);
    setUpload(null);
    resetPlanAcceptance();
    setDrafts([]);
    setMode("upload");
    setBusy(true);
    const data = new FormData();
    data.append("file", file);
    const provider = !forceBuiltin && useHandwriting ? handwritingProvider : null;
    data.append("reader", provider ? "vision" : "builtin");
    if (provider) {
      data.append("externalProcessingConsent", "true");
      data.append("externalProcessingProvider", provider);
    }
    try {
      const result = await api<UploadResult>("/prescriptions/upload", {
        method: "POST",
        body: data,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      setUpload(result);
      setDrafts(
        result.medications.length
          ? result.medications.map((m) => ({
              ...blank(),
              ...m,
              startDate: m.startDate || today,
              times: m.times?.length ? m.times : [""],
              durationDays: m.durationDays || "",
              scheduleMode: "fixed",
              noEndDateConfirmed: false,
              reviewed: false,
              timeSource: m.times?.length ? "prescription" : undefined,
            }))
          : [],
      );
      setMode(result.plan ? "preview" : "manual");
    } catch (err) {
      if (!controller.signal.aborted) {
        setError((err as Error).message);
        if (provider) setFailedHandwritingFile(file);
      }
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  async function createScanSchedule() {
    if (!upload || !canCreatePlan) {
      setError("Check the complete plan and accept its reminder preferences before creating the schedule.");
      return;
    }
    setError("");
    setBusy(true);
    try {
      const result = await post<{ medications: Medication[]; scheduledDoseCount?: number; firstScheduledAt?: string }>(`/prescriptions/${upload.id}/confirm`, {
        mode: "automatic", reviewed: true,
        acceptSuggestedTimes: acceptedSuggestedTimes,
        acceptNoEndDateReminders: acceptedNoEndDateReminders,
      });
      await refresh();
      notify("Your prescription is confirmed and the schedule is ready.");
      onClose();
      navigate(result.firstScheduledAt
        ? `/schedule?date=${dateInZone(result.firstScheduledAt, state.patient.timeZone)}`
        : "/schedule");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (hasUnsupportedSchedule) {
      setError("One or more medications need a different dosing plan. Check the flagged instructions with your care team before creating a daily schedule.");
      return;
    }
    if (!drafts.length || !drafts.every((d) => d.reviewed)) {
      setError(
        "Review and confirm every medication against the original prescription.",
      );
      return;
    }
    if (drafts.some((draft) => missingPrescriptionFields(draft).length)) {
      setError("Check every required field. Enter the written duration, or confirm that no end date is written to use ongoing reminders.");
      return;
    }
    setError("");
    setBusy(true);
    const payload = drafts.map((d) => ({
      ...(upload && d.candidateId ? { candidateId: d.candidateId } : {}),
      name: d.name,
      strength: d.strength,
      dose: d.dose,
      instructions: d.instructions,
      startDate: d.startDate,
      durationDays: d.scheduleMode === "ongoing" ? null : Number(d.durationDays),
      scheduleMode: d.scheduleMode,
      ...(d.scheduleMode === "ongoing" ? { noEndDateConfirmed: d.noEndDateConfirmed } : {}),
      color: d.color,
      times: [...new Set(d.times)].sort(),
      reviewed: true,
      frequency: d.frequency || "",
    }));
    try {
      if (medication) await patch(`/medications/${medication.id}`, payload[0]);
      else if (upload)
        await post(`/prescriptions/${upload.id}/confirm`, {
          medications: payload,
        });
      else await post("/medications/batch", { medications: payload });
      await refresh();
      notify(
        medication
          ? "Medication details updated."
          : "Prescription confirmed and schedule created.",
      );
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      title={
        medication
          ? "Review medication details"
          : mode === "preview"
            ? plan?.ready ? "Check your schedule" : "Check your prescription"
          : upload
            ? "Review extracted details"
            : "Add a prescription"
      }
      subtitle={
        medication
          ? "Use the prescribed instructions to check every field."
          : mode === "preview"
            ? "Prepared from your scan. No typing needed when the instructions are complete."
          : upload
            ? "OCR creates a draft. You confirm the details before a schedule starts."
            : "Upload a prescription image or enter the prescribed details."
      }
      onClose={onClose}
      wide
      footer={
        <>
          <span className="modal-footer-note">
            <Info size={14} />
            Schedules start only after your review.
          </span>
          <button
            className="button secondary"
            onClick={onClose}
            disabled={busy}
          >
            Cancel
          </button>
          {mode === "manual" && hasDrafts && (
            <button
              className="button primary"
              disabled={busy || hasUnsupportedSchedule}
              onClick={() => form.current?.requestSubmit()}
            >
              {busy ? <Spinner /> : <Check size={16} />}Confirm &{" "}
              {medication ? "save" : "create schedule"}
            </button>
          )}
          {mode === "preview" && !!plan?.medications.length && (
            <button className="button primary" disabled={busy || !canCreatePlan} onClick={createScanSchedule}>
              {busy ? <Spinner /> : <Check size={16} />}
              Confirm &amp; create schedule
            </button>
          )}
        </>
      }
    >
      <input
        ref={input}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        className="sr-only"
        onChange={(e) => {
          readFile(e.target.files?.[0]);
          e.target.value = "";
        }}
        aria-label="Prescription image"
        disabled={busy}
      />
      {!medication && (
        <ol className="prescription-steps" aria-label="Prescription steps">
          {["Scan", "Review", "Schedule"].map((step, index) => (
            <li key={step} aria-current={(mode === "upload" ? index === 0 : index === 1) ? "step" : undefined}>
              <span>{index + 1}</span>{step}
            </li>
          ))}
        </ol>
      )}
      {!medication && !upload && (
        <div className="prescription-tabs">
          <button
            className={mode === "upload" ? "active" : ""}
            disabled={busy}
            onClick={() => { resetPlanAcceptance(); resetDraftAcceptance(); setMode("upload"); }}
          >
            <ScanLine size={17} />
            Scan a prescription
          </button>
          <button
            className={mode === "manual" ? "active" : ""}
            disabled={busy}
            onClick={() => {
              resetPlanAcceptance();
              resetDraftAcceptance();
              setDrafts((items) => items.length ? items : [blank()]);
              setMode("manual");
            }}
          >
            <PencilLine size={17} />
            Enter details manually
          </button>
        </div>
      )}
      {!medication && handwritingProvider && mode !== "preview" && (
        <label className="check-row prescription-handwriting-consent">
          <input type="checkbox" checked={useHandwriting} disabled={busy}
            onChange={(event) => setUseHandwriting(event.target.checked)} />
          <span><strong>Use handwriting recognition</strong><br />
            Send this prescription image to {handwritingProvider} for extraction. The provider’s data-use terms apply.
          </span>
        </label>
      )}
      {mode === "upload" ? (
        <>
          <div
            className={`upload-zone ${drag ? "dragging" : ""}`}
            onDragOver={(e) => {
              e.preventDefault();
              setDrag(true);
            }}
            onDragLeave={() => setDrag(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDrag(false);
              readFile(e.dataTransfer.files[0]);
            }}
          >
            <span className="upload-zone-icon">
              {busy ? (
                <Spinner label="Reading prescription" />
              ) : (
                <ImageUp size={30} />
              )}
            </span>
            <h3>
              {busy
                ? "Reading your prescription…"
                : "Upload a prescription image"}
            </h3>
            <p>
              {busy
                ? "Reading the image. Review the extracted fields before confirming."
                : "Drag an image here or choose a file."}
            </p>
            <button
              className="button primary"
              disabled={busy}
              onClick={() => input.current?.click()}
            >
              <Upload size={16} />
              Choose prescription image
            </button>
            <small>JPG, PNG or WebP · Up to 4 MB</small>
          </div>
          {failedHandwritingFile && (
            <button type="button" className="button secondary" disabled={busy} onClick={() => {
              setUseHandwriting(false);
              void readFile(failedHandwritingFile, true);
            }}>
              Retry with built-in reader
            </button>
          )}
          <p className="subtle-note">
            <Info size={13} />
            Use a close, well-lit image with the full medication instructions.
            Images are deleted from the server after extraction.
          </p>
        </>
      ) : mode === "preview" && plan ? (
        <div className="prescription-plan">
          <div className="prescription-plan-header">
            <span className="prescription-plan-icon"><CalendarDays size={23} /></span>
            <div>
              <h3>{plan.medicationCount ? `${plan.medicationCount} medication${plan.medicationCount === 1 ? "" : "s"} read` : "No medications read"}</h3>
              <p>{plan.ready ? "Your daily plan is prepared. Check it against the prescription." : "Some instructions need a clearer scan or help from your care team."}</p>
            </div>
          </div>
          {plan.medicationCount > 0 && (
            <div className="prescription-plan-facts">
              <span><CalendarDays size={15} /> Starts {planDate(plan.startDate)}</span>
              <span><Clock3 size={15} /> {plan.timeZone}</span>
              {plan.ready && <span>{plan.requiresNoEndDateAcceptance
                ? `${plan.totalDoseCount} reminders prepared · ongoing plans roll forward ${plan.reminderHorizonDays} days at a time`
                : `${plan.totalDoseCount} scheduled doses across the course`}</span>}
            </div>
          )}
          {plan.medicationCount > 0 && <p className="prescription-ongoing-note">Reminders begin with the next scheduled dose. Earlier doses are not marked missed.</p>}
          {preview && (
            <details className="prescription-source">
              <summary>Compare with your prescription image</summary>
              <img src={preview} alt="Your uploaded prescription for checking extracted details" />
            </details>
          )}
          {!plan.medicationCount && (
            <div className="prescription-empty">
              <h3>We couldn’t read the medication instructions clearly.</h3>
              <p>Take a close, well-lit photo of the full instructions. You can also ask a caregiver to help check the prescription.</p>
            </div>
          )}
          <div className="prescription-plan-list">
            {plan.medications.map((item, index) => (
              <section className="prescription-plan-medication" key={item.candidateId || index}>
                <div className="prescription-plan-medication-heading">
                  <span className="prescription-plan-number">{index + 1}</span>
                  <div>
                    <h3>{item.name || "Medication name needs checking"}</h3>
                    <p>{item.strength || "Strength not read"}</p>
                  </div>
                  <span className="badge">{item.ready ? "Ready to check" : "Needs attention"}</span>
                </div>
                <dl className="prescription-plan-details">
                  <div><dt>Amount per dose</dt><dd>{item.dose || "Not read"}</dd></div>
                  <div><dt>Course</dt><dd>{item.scheduleMode === "ongoing" ? "No end date written" : item.durationDays ? `${item.durationDays} day${item.durationDays === 1 ? "" : "s"}` : "Not specified or not read"}</dd></div>
                  {item.frequency && <div><dt>Frequency</dt><dd>{frequencyLabel(item.frequency)}</dd></div>}
                  {item.instructions && <div><dt>Instructions</dt><dd>{item.instructions}</dd></div>}
                </dl>
                {item.scheduleMode === "ongoing" && <p className="prescription-ongoing-note"><span>Reminders continue until paused.</span>{" "}This reminder setting does not prescribe how long to take the medication. Check the original prescription and your care team’s stopping instructions.</p>}
                <div className="prescription-plan-times">
                  <span>{item.timeSource === "suggested" ? "Suggested reminder times" : "Prescribed times"}</span>
                  {item.times.length ? <div>{item.times.map((time) => <time key={time} dateTime={time}>{clockLabel(time)}</time>)}</div>
                    : <p>Exact times need to be checked with your care team.</p>}
                </div>
                {!!item.missingFields.length && <p className="prescription-plan-missing">Still needed: {item.missingFields.map((field) => fieldName[field] || field).join(", ")}. Include the full instructions in a new photo or ask a caregiver to help.</p>}
                {item.blockedReasons.map((reason, reasonIndex) => <p className="review-warning" key={reasonIndex}><Info size={16} />{reason}</p>)}
              </section>
            ))}
          </div>
          {plan.medicationCount > 0 && !plan.ready && <p className="review-warning"><Info size={16} />We need the missing or unclear instructions before starting this schedule. Nothing has been scheduled yet.</p>}
          {plan.ready && (
            <div className="prescription-plan-confirmation">
              {plan.requiresTimeAcceptance && <label className="check-row">
                <input type="checkbox" aria-label="Use these suggested reminder times" checked={acceptedSuggestedTimes} disabled={busy} onChange={(event) => setAcceptedSuggestedTimes(event.target.checked)} />
                <span><strong>Use these suggested reminder times</strong><br />These clock times were proposed by RecoverTrack, not written on the prescription. Check that they fit the prescribed instructions.</span>
              </label>}
              {plan.requiresNoEndDateAcceptance && <label className="check-row">
                <input type="checkbox" aria-label="Use ongoing reminders for prescriptions with no end date" checked={acceptedNoEndDateReminders} disabled={busy} onChange={(event) => setAcceptedNoEndDateReminders(event.target.checked)} />
                <span><strong>Use ongoing reminders for prescriptions with no end date</strong><br />I checked that no end date is written. Keep reminders running until I pause them; this does not set a treatment duration.</span>
              </label>}
              <label className="check-row">
                <input type="checkbox" checked={planReviewed} disabled={busy} onChange={(event) => setPlanReviewed(event.target.checked)} />
                <span>I checked this plan against the prescription</span>
              </label>
            </div>
          )}
          <div className="prescription-scan-actions">
            <button type="button" className={`button ${plan.medicationCount ? "secondary" : "primary"} small`} disabled={busy} onClick={() => input.current?.click()}>
              <ScanLine size={15} />{plan.medicationCount ? "Scan another image" : "Try another image"}
            </button>
            <button type="button" className="button ghost small" disabled={busy} onClick={() => {
              resetPlanAcceptance();resetDraftAcceptance();setError("");
              setDrafts((items) => items.length ? items : [blank()]);setMode("manual");
            }}><PencilLine size={15} />{plan.medicationCount ? "Edit details" : "Enter details manually"}</button>
          </div>
          <details className="raw-text prescription-raw-text">
            <summary>See extracted prescription text</summary>
            <pre>{upload.text || "No readable text was found."}</pre>
          </details>
        </div>
      ) : (
        <form onSubmit={submit} ref={form} className="form-stack">
          {upload && (
            <div className="prescription-scan-summary">
              <div className="upload-state">
                <FileImage size={22} />
                <div>
                  <strong>{upload.filename}</strong>
                  <span>Read with {upload.engine} · Draft only</span>
                </div>
                <span className={`badge ${hasDrafts ? "purple" : "amber"}`}>
                  {hasDrafts ? `${drafts.length} medication${drafts.length === 1 ? "" : "s"} found` : "No medications read"}
                </span>
              </div>
              {plan && <button type="button" className="button ghost small prescription-original-plan" disabled={busy} onClick={() => {
                resetPlanAcceptance();resetDraftAcceptance();setError("");setMode("preview");
              }}>Use original scan plan</button>}
              {hasDrafts && (
                <p className="review-warning">
                  <Info size={16} />
                  Check the extracted details against your prescription. Missing
                  values stay blank; schedules start after your confirmation.
                </p>
              )}
              {preview && (
                <details className="prescription-source">
                  <summary>Compare with your prescription image</summary>
                  <img src={preview} alt="Your uploaded prescription for checking extracted details" />
                </details>
              )}
              {hasDrafts ? (
                <div className="prescription-scan-actions">
                  <button type="button" className="button secondary small" disabled={busy} onClick={() => input.current?.click()}>
                    {busy ? <Spinner /> : <ScanLine size={15} />}
                    {busy ? "Reading replacement image…" : "Scan another image"}
                  </button>
                  <span className="subtle-note">A new scan replaces these unconfirmed details.</span>
                </div>
              ) : (
                <div className="prescription-empty">
                  <h3>We couldn’t read the medication instructions clearly.</h3>
                  <p>Try a sharper, straight-on photo with the medication section filling the image. Printed headings can be readable even when handwriting is unclear.</p>
                  <div className="prescription-scan-actions">
                    <button type="button" className="button primary" disabled={busy} onClick={() => input.current?.click()}>
                      {busy ? <Spinner /> : <ScanLine size={16} />}
                      {busy ? "Reading prescription…" : "Try another image"}
                    </button>
                    <button type="button" className="button secondary" disabled={busy} onClick={() => setDrafts([blank()])}>Enter prescribed details</button>
                  </div>
                </div>
              )}
            </div>
          )}
          {drafts.map((draft, index) => {
            const missing = missingPrescriptionFields(draft);
            const suggestion = dailyReminderSuggestion(draft.frequency);
            return (
            <section className="review-medication" key={index}>
              <div className="review-medication-heading">
                <h3>
                  <span className={`dose-icon ${draft.color}`}>
                    <PencilLine size={17} />
                  </span>
                  {draft.name || (drafts.length > 1 ? `Medication ${index + 1}` : "Medication details")}
                </h3>
                {drafts.length > 1 && (
                  <button
                    type="button"
                    className="icon-button"
                    onClick={() =>
                      setDrafts((items) => items.filter((_, i) => i !== index))
                    }
                    aria-label={`Remove medication ${index + 1}`}
                  >
                    <Trash2 size={17} />
                  </button>
                )}
              </div>
              {upload && (
                <p className="prescription-completeness">
                  {missing.length ? `Still needed: ${missing.join(", ")}. Check these against the prescription.` : "All required fields are filled. Check each value before confirming."}
                </p>
              )}
              {draft.scheduleSupported === false && (
                <p className="review-warning"><Info size={16} />
                  {draft.scheduleWarnings?.join(" ") || "These instructions need a different dosing plan. Check them with your care team before using a daily schedule."}
                </p>
              )}
              <div className="field-row">
                <label className="field">
                  Medication name
                  <input
                    required
                    data-missing={Boolean(upload && !draft.name.trim())}
                    value={draft.name}
                    onChange={(e) => update(index, "name", e.target.value)}
                    placeholder="Exactly as prescribed"
                    maxLength={120}
                  />
                </label>
                <label className="field">
                  Strength
                  <input
                    required
                    data-missing={Boolean(upload && !draft.strength.trim())}
                    value={draft.strength}
                    onChange={(e) => update(index, "strength", e.target.value)}
                    placeholder="e.g. 10 mg"
                    maxLength={60}
                  />
                </label>
              </div>
              <div className="field-row">
                <label className="field">
                  Amount per dose
                  <input
                    required
                    data-missing={Boolean(upload && !draft.dose.trim())}
                    value={draft.dose}
                    onChange={(e) => update(index, "dose", e.target.value)}
                    placeholder="e.g. 1 tablet"
                    maxLength={80}
                  />
                </label>
                <label className="field">
                  Instructions
                  <input
                    value={draft.instructions}
                    onChange={(e) =>
                      update(index, "instructions", e.target.value)
                    }
                    placeholder="e.g. After food, as prescribed"
                    maxLength={500}
                  />
                </label>
              </div>
              <div className="field-row">
                <label className="field">
                  Start date
                  <input
                    type="date"
                    required
                    value={draft.startDate}
                    onChange={(e) => update(index, "startDate", e.target.value)}
                  />
                </label>
                <label className="field">
                  Duration in days
                  <input
                    type="number"
                    min={1}
                    max={90}
                    required={draft.scheduleMode !== "ongoing"}
                    disabled={draft.scheduleMode === "ongoing"}
                    value={draft.durationDays ?? ""}
                    data-missing={Boolean(upload && draft.scheduleMode !== "ongoing" && !draft.durationDays)}
                    onChange={(e) =>
                      update(index, "durationDays", e.target.value)
                    }
                    placeholder="As prescribed"
                  />
                </label>
              </div>
              <label className="check-row prescription-no-end-date">
                <input type="checkbox" aria-label="No written end date" checked={draft.noEndDateConfirmed} disabled={busy}
                  onChange={(event) => chooseNoEndDate(index, event.target.checked)} />
                <span><strong>No written end date</strong><br />I checked the original prescription. Use ongoing reminders until paused; this does not set how long treatment should continue.</span>
              </label>
              {medication?.scheduleMode === "ongoing" && !draft.noEndDateConfirmed && <p className="prescription-time-source">This medication currently uses ongoing reminders. Confirm “No written end date” again to keep that reminder setting, or enter a written duration.</p>}
              <label className="field">
                Daily dose times <span>({state.patient.timeZone})</span>
              </label>
              {draft.frequency && (
                <div className="prescription-frequency">
                  <p className="subtle-note">Read as: {frequencyLabel(draft.frequency)} ({draft.frequency}).</p>
                  {suggestion && draft.times.every((time) => !time) && (
                    <button type="button" className="button secondary small" disabled={busy}
                      onClick={() => update(index, "times", [...suggestion.times])}>
                      Use daily reminder times
                    </button>
                  )}
                </div>
              )}
              {suggestion && draft.times.every((time) => !time) && (
                <p className="prescription-time-source">Optional reminder times: {suggestion.times.join(", ")} ({state.patient.timeZone}). These are chosen in the app, not read from the prescription. Check that they match your prescribed plan.</p>
              )}
              <div className="time-inputs">
                {draft.times.map((time, t) => (
                  <div className="time-input" key={t}>
                    <input
                      type="time"
                      required
                      data-missing={Boolean(upload && !time)}
                      value={time}
                      onChange={(e) =>
                        update(
                          index,
                          "times",
                          draft.times.map((v, i) =>
                            i === t ? e.target.value : v,
                          ),
                        )
                      }
                      aria-label={`Dose time ${t + 1} for medication ${index + 1}`}
                    />
                    {draft.times.length > 1 && (
                      <button
                        type="button"
                        className="icon-button"
                        onClick={() =>
                          update(
                            index,
                            "times",
                            draft.times.filter((_, i) => i !== t),
                          )
                        }
                        aria-label={`Remove dose time ${t + 1}`}
                      >
                        <X size={14} />
                      </button>
                    )}
                  </div>
                ))}
                {draft.times.length < 6 && (
                  <button
                    type="button"
                    className="button secondary small"
                    onClick={() => update(index, "times", [...draft.times, ""])}
                  >
                    <Plus size={14} />
                    Add time
                  </button>
                )}
              </div>
              {draft.timeSource === "chosen" && (
                <p className="prescription-time-source">Reminder times chosen here. Confirm they match your prescribed instructions.</p>
              )}
              <div className="color-field">
                <span>Schedule marker</span>
                {(["purple", "green", "amber", "blue"] as Color[]).map(
                  (color, marker) => (
                    <button
                      type="button"
                      aria-label={`Use schedule marker ${marker + 1}`}
                      aria-pressed={draft.color === color}
                      className={`color-option ${color} ${draft.color === color ? "selected" : ""}`}
                      key={color}
                      onClick={() => update(index, "color", color)}
                    >
                      {draft.color === color ? <Check size={13} /> : marker + 1}
                    </button>
                  ),
                )}
              </div>
              <label className="check-row review-confirmation">
                <input
                  type="checkbox"
                  checked={draft.reviewed}
                  onChange={(e) => update(index, "reviewed", e.target.checked)}
                  required
                />
                <span>
                  {draft.scheduleMode === "ongoing"
                    ? "I checked the name, strength, dose and times against the original prescription, and confirmed no end date is written."
                    : "I checked the name, strength, dose, times and duration against the original prescription."}
                </span>
              </label>
            </section>
          )})}
          {drafts.length > 1 && (
            <div className="prescription-review-all">
              <p>Review every medication, then confirm them together.</p>
              <button type="button" className="button secondary small" disabled={busy || drafts.every((draft) => draft.reviewed)}
                onClick={() => setDrafts((items) => items.map((item) => ({...item, reviewed: true})))}>
                <Check size={15} />
                {drafts.every((draft) => draft.reviewed) ? "All medication details reviewed" : "I checked all medication details"}
              </button>
            </div>
          )}
          {!medication && hasDrafts && (
            <button
              type="button"
              className="button ghost add-medication"
              onClick={() => setDrafts((items) => [...items, blank()])}
            >
              <Plus size={16} />
              Add another medication
            </button>
          )}
          {upload && (
            <details className="raw-text prescription-raw-text">
              <summary>See extracted prescription text</summary>
              <pre>{upload.text || "No readable text was found."}</pre>
            </details>
          )}
        </form>
      )}
      {error && (
        <p className="auth-error" role="alert">
          {error}
        </p>
      )}
    </Modal>
  );
}
