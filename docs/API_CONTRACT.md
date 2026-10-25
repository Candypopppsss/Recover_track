# RecoverTrack API

The browser uses same-origin `/api` requests with an HttpOnly session cookie. Vite proxies these during development. Errors are JSON `{ "error": "message" }`, with an optional safe `code` for service setup failures. Patient-local calendar dates use `YYYY-MM-DD`; timestamps use ISO UTC and the profile stores an IANA timezone. Access is scoped to one authorized household per account. Local/Docker deployments use a private Python intelligence API with the shared `x-internal-token` header when configured; Vercel uses the in-process Node adapter.

## Authentication

| Method and route | Body | Behavior |
| --- | --- | --- |
| GET `/auth/me` | — | Current user, patient and demo flag; sharing consent is checked. |
| POST `/auth/register` | `name, email, password, patientName, surgery?, timeZone?` | Creates an empty caregiver-owned household; password minimum 10 characters. |
| POST `/auth/login` | `email, password` | Creates a fresh session. |
| POST `/auth/demo` | `role?: caregiver\|patient\|doctor` | Creates an isolated household with clearly fictional seeded records. |
| POST `/auth/logout` | `{}` | Invalidates the current session. |

Demo accounts cannot invite or join real households. New personal accounts cannot self-assign clinician roles; they must accept a caregiver-created invitation.

## Recovery records

GET `/state` returns `user, demo, patient, medications, doses, doseRange, checkIns, prescriptions, notifications, activity, risk, settings, consent, careTeam, callbacks, auditLog`. Its compact dose list covers the previous 14 days, today and the coming 7 days. `doseRange` is `{from,to}` for the earliest and latest dose dates across the authorized household's complete history, in the patient's timezone, or `null` when there are no doses. Patient views do not receive the audit log. Read operations are audited. The frontend polls every 30 seconds; a long-running API's reminder worker also runs every 30 seconds. Vercel evaluates reminders on requests.

GET `/doses?from=YYYY-MM-DD&to=YYYY-MM-DD` returns `{doses:[...]}` for an inclusive patient-local date range of 1–31 days. Both dates are required; invalid, reversed or larger ranges return 400. Results belong only to the authenticated household, honor sharing consent, include projected status using the current grace period and are sorted by scheduled timestamp. The schedule loads one seven-day range at a time, allowing full medication courses and older history without enlarging `/state` responses.

| Method and route | Body | Permission and behavior |
| --- | --- | --- |
| GET `/doses?from=...&to=...` | — | Authorized household; inclusive patient-local range, maximum 31 days. |
| POST `/medications` | Medication fields + `reviewed:true` | Caregiver; creates one reviewed schedule. |
| POST `/medications/batch` | `{medications:[...]}` | Caregiver; validates every medication before creating any schedules. |
| PATCH `/medications/:id` | Editable fields, `reviewed:true`; or `status` alone | Caregiver; changing prescribed fields requires review again. Preserves historical dose records. |
| DELETE `/medications/:id` | — | Caregiver; archives medication and removes future unrecorded doses. |
| POST `/doses/:id/check-in` | `status: taken\|skipped, note?` | Patient/caregiver; duplicate recording returns 409. Doses more than one hour in the future cannot be recorded. |
| POST `/doses/:id/undo` | `{}` | Patient/caregiver; corrects an existing report and audits the correction. |
| POST `/checkins` | `pain:0..10, mobility:resting\|assisted\|independent, note?, date?` | Patient/caregiver; one record per patient-local day, repeat submissions update that record. Today or previous 14 days only. |
| PATCH `/patient` | `name?, age?, surgery?, recoveryStart?, recoveryDays?, timeZone?` | Caregiver; pause active medications before a timezone change, then review/reactivate them. |
| PATCH `/settings` | `remindersEnabled?, missedAlertsEnabled?, graceMinutes?` | Caregiver; grace period 15–120 minutes. |
| PATCH `/consent` | `app?, caregiver?, clinician?, outreach?` | Caregiver; app consent withdrawal pauses new recording, reminders and attention processing. Owner retains read/export access. Revoked sharing blocks invited caregiver/clinician access. |
| POST `/notifications/read` | `{ids?:string[]}` | Marks selected notifications read; omission marks all. |
| POST `/callbacks/:id/resolve` | `{note?}` | Caregiver/clinician; resolves a household callback. Resolved callbacks do not reopen for unchanged attention on the same local day. |
| GET `/export` | — | Authorized household dose history as CSV, including spreadsheet-formula mitigation. |

A medication contains `name, strength, dose, instructions, times:string[], startDate, durationDays, color`. Times are explicit 24-hour local times; duration is 1–90 days. Color is `purple|green|amber|blue`. Status is `active|paused|completed`. A check-in records a report, not proof of ingestion. Scheduling rejects nonexistent local times at daylight-saving transitions rather than silently shifting them.

An ongoing reminder record instead has `scheduleMode:"ongoing", durationDays:null, noEndDateConfirmed:true`. This is a reminder preference, not a prescribed indefinite course. Initial reminders cover up to 30 calendar days; authorized `/state` and `/doses` requests renew them under a household lock, bounded to the next 90 calendar days. `generatedThroughDate` records the materialized window, while active ongoing records extend `doseRange.to` to the navigable horizon. Pausing, completing or archiving stops future generation. App-processing consent withdrawal also stops renewal. Existing taken/skipped reports are preserved. Newly scanned medications and resumed reminders use `monitoringStartedAt` so enrollment does not fabricate earlier missed doses.

## Prescription review

1. POST `/prescriptions/upload` with multipart field `file`. Accepts valid PNG/JPEG/WebP images up to 4 MB. Returns a draft with actual OCR text, candidate fields and a separate `plan`. Source times stay blank unless written explicitly. `plan` contains proposed medication courses, completeness, missing fields, blocking reasons and dose counts. Proposed reminder times are marked `timeSource:"suggested"`; `requiresTimeAcceptance` indicates that the user must accept them. Uploading never creates medication records or doses.
2. The default UI displays the plan without editable medication fields. The user checks it against the prescription. `durationStatus` distinguishes `written`, `not_written` and `unclear`. Verified absent end dates prepare an ongoing reminder option with a null treatment duration; unknown or unreadable durations remain blocked. Missing names, strengths or dose amounts also block automatic scheduling.
3. POST `/prescriptions/:id/confirm` with `{mode:"automatic",reviewed:true,acceptSuggestedTimes?:boolean,acceptNoEndDateReminders?:boolean}` creates the stored plan. The API derives all medication values from the saved extraction, rejects client medication overrides, checks the patient timezone, and requires the relevant acceptance for proposed clock times or ongoing reminders. Every course is validated before any is saved. A second confirmation returns 409. The response includes `medications`, `scheduledDoseCount` and `firstScheduledAt`; the browser opens the calendar at that first new dose.
4. Optional manual editing uses the existing `{medications:[{...fields,reviewed:true}],criticalityFlag?}` confirmation body. Review is required for each medication. Raw draft text, fields and plan are removed after confirmation; original images are never stored long term.

OCR confidence is an engine signal, not calibrated medication correctness. A
prepared plan is a review aid. Suggested clock times are user-approved reminder
preferences, not instructions inferred from the prescription.

Prescription history retains separate uploaded records and version metadata. This version does not perform clinical prescription comparison or automatic medication reconciliation.

## Care-circle invitations

POST `/care-team/invitations` with `{role:caregiver|patient|doctor,email?}` creates a hashed, single-use code valid for 48 hours. Caregiver/clinician sharing must be enabled for those roles. The returned `{code,expiresAt}` is shared privately by the user; no email is sent.

An authenticated personal account with no existing recovery records accepts using POST `/care-team/join` with `{code}`. Optional email binding is enforced. Joining changes its household and role and rotates the session. This implementation supports one household per account. PostgreSQL and MongoDB backends coordinate mutations across API instances; local SQLite uses one API process. Hospital-wide identity/membership management is not implemented.

## Intelligence service

- GET `/health`: OCR availability and scoring method. Readiness metadata is public within the private service network.
- POST `/ocr`: multipart `file`; actual local Tesseract by default. Optional TrOCR requires preinstalled verified local model/dependencies. Incomplete/ambiguous fields remain empty. The local OCR operation times out after 45 seconds.
- POST `/risk`: de-identified `{doses:[{scheduledAt,status}],checkIns:[{date,pain,mobility}],timeZone}`. Returns `{score,level,explanation,features,experimental:true,modelVersion}`. Level is `low|moderate|high|unavailable`. Insufficient recent records return a null score. The rules-based score highlights recorded patterns for human review; it is not a complication probability or medication instruction.

GET `/api/health` reports the API database and OCR service status. When intelligence is unavailable, manual medication entry and record keeping remain useful; OCR returns an actionable error and attention is explicitly unavailable.
