import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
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
} from "lucide-react";
import { api, post, patch } from "../api";
import { todayInZone, useApp } from "../context";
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
  durationDays: number | string;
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
}
export default function PrescriptionModal({
  onClose,
  medication,
}: {
  onClose: () => void;
  medication?: Medication;
}) {
  const { state, refresh, notify } = useApp();
  const today = todayInZone(state.patient.timeZone);
  const blank = (): Draft => ({
    name: "",
    strength: "",
    dose: "",
    instructions: "",
    times: [""],
    startDate: today,
    durationDays: "",
    color: "purple",
    reviewed: false,
  });
  const [mode, setMode] = useState<"upload" | "manual">(
    medication ? "manual" : "upload",
  );
  const [drafts, setDrafts] = useState<Draft[]>(
    medication ? [{ ...medication, reviewed: false }] : [blank()],
  );
  const [upload, setUpload] = useState<UploadResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [drag, setDrag] = useState(false);
  const [preview, setPreview] = useState<string | null>(null);
  const [handwritingAvailable, setHandwritingAvailable] = useState(false);
  const [useHandwriting, setUseHandwriting] = useState(false);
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
    api<{ handwritingAvailable: boolean }>("/prescriptions/capabilities", {signal: controller.signal})
      .then((result) => {
        if (!controller.signal.aborted) setHandwritingAvailable(result.handwritingAvailable === true);
      })
      .catch(() => { /* Built-in OCR remains available without a provider. */ });
    return () => controller.abort();
  }, []);
  const hasDrafts = drafts.length > 0;
  const hasUnsupportedSchedule = drafts.some((draft) => draft.scheduleSupported === false);
  function update(
    index: number,
    field: keyof Draft,
    value: Draft[keyof Draft],
  ) {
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
  async function readFile(file?: File) {
    if (!file) return;
    setError("");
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
    setDrafts([]);
    setMode("upload");
    setBusy(true);
    const data = new FormData();
    data.append("file", file);
    data.append("reader", useHandwriting && handwritingAvailable ? "vision" : "builtin");
    if (useHandwriting && handwritingAvailable)
      data.append("externalProcessingConsent", "true");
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
              reviewed: false,
              timeSource: m.times?.length ? "prescription" : undefined,
            }))
          : [],
      );
      setMode("manual");
    } catch (err) {
      if (!controller.signal.aborted) setError((err as Error).message);
    } finally {
      if (!controller.signal.aborted) setBusy(false);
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
    setError("");
    setBusy(true);
    const payload = drafts.map((d) => ({
      ...(upload && d.candidateId ? { candidateId: d.candidateId } : {}),
      name: d.name,
      strength: d.strength,
      dose: d.dose,
      instructions: d.instructions,
      startDate: d.startDate,
      durationDays: Number(d.durationDays),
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
          : upload
            ? "Review extracted details"
            : "Add a prescription"
      }
      subtitle={
        medication
          ? "Use the prescribed instructions to check every field."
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
      {!medication && !upload && (
        <div className="prescription-tabs">
          <button
            className={mode === "upload" ? "active" : ""}
            disabled={busy}
            onClick={() => setMode("upload")}
          >
            <ScanLine size={17} />
            Scan a prescription
          </button>
          <button
            className={mode === "manual" ? "active" : ""}
            disabled={busy}
            onClick={() => {
              setDrafts((items) => items.length ? items : [blank()]);
              setMode("manual");
            }}
          >
            <PencilLine size={17} />
            Enter details manually
          </button>
        </div>
      )}
      {!medication && handwritingAvailable && (
        <label className="check-row prescription-handwriting-consent">
          <input type="checkbox" checked={useHandwriting} disabled={busy}
            onChange={(event) => setUseHandwriting(event.target.checked)} />
          <span><strong>Use handwriting recognition</strong><br />
            Send this prescription image to Google for extraction. Google’s data-use terms apply.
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
          <p className="subtle-note">
            <Info size={13} />
            Use a close, well-lit image with the full medication instructions.
            Images are deleted from the server after extraction.
          </p>
        </>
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
                    required
                    value={draft.durationDays}
                    data-missing={Boolean(upload && !draft.durationDays)}
                    onChange={(e) =>
                      update(index, "durationDays", e.target.value)
                    }
                    placeholder="As prescribed"
                  />
                </label>
              </div>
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
                  I checked the name, strength, dose, times and duration against
                  the original prescription.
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
