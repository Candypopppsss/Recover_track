# Prescription recognition

The default flow is **scan → check the prepared schedule → confirm**. Complete
prescriptions need no typing. The app displays medication amounts, course
lengths and dose times as a read-only preview. Manual entry and editing remain
separate options. A legible prescription with no written end date can use
explicitly accepted ongoing reminders without entering a course length. A
written but unreadable duration remains blocked, as do unreadable strengths,
amounts and medicine names.

When a clear daily frequency is written without clock times, a separate plan
can propose reminder preferences. They are labelled as suggestions and require
explicit acceptance. The extracted source fields stay unchanged. The API builds
the schedule from the stored extraction after confirmation; it does not trust
medication values supplied by the automatic-confirmation client.

Ongoing reminders store a null treatment duration. The 30-day rolling calendar
is an application window, not a prescription to keep taking medicine for 30
days. Opening the app or calendar renews reminders while the medication remains
active and app processing consent is enabled. Pause or archive stops future
entries. The confirmation opens the calendar at the first new reminder, and
doses before enrollment are not invented as missed history.

## Built-in reader

The bundled Tesseract.js reader needs no API key. It compares the original
image, an enhanced image and a medication-region reading. A blue-ink pass is
also available when coloured writing is present. Candidate selection favours
medication fields over a clearly printed clinic header. Recognition and
preprocessing have a shared 42-second deadline; worker images and text remain
in memory during recognition.

The parser supports common frequency abbreviations, fractional tablet amounts,
wrapped instructions, explicit AM/PM times and written course lengths. It keeps
the source line with each draft. A frequency such as BID does not specify a
clock time: the review screen offers an optional reminder-time preference that
the caregiver explicitly chooses. Omitted durations stay blank.

Handwriting remains unreliable with Tesseract. Better preprocessing does not
establish that a recognized drug name or dose is correct.

## Optional handwriting reader

Azure Document Intelligence (F0) is preferred when both Azure settings are present.
It transcribes the image, then RecoverTrack parses the text into a review draft.
When Azure does not return a readable duration, the draft requires review and does
not offer an open-ended schedule. See [the deployment settings](DEPLOYMENT.md#handwriting-recognition)
for connection details. You can retry a failed cloud scan using the built-in reader.

To use Google Gemini instead:

1. Create a Google AI Studio API key in a project using its free quota. Do not
   enable billing or upgrade the plan for this application.
2. Add `GEMINI_API_KEY` to private Vercel Production environment variables and
   redeploy. Keep this value out of Git and out of frontend `VITE_` variables.
   The existing sensitive-variable spelling `Gemini_API_Key` is also accepted;
   `GEMINI_API_KEY` takes precedence when both are present.
3. On each upload, explicitly select handwriting recognition and agree to send
   that image to Google. The built-in reader stays the default.

This uses Gemini 3.5 Flash-Lite by default with a structured response. If the default
model is unavailable, the server lists Google's currently available Flash/Lite
models and tries up to two replacements under the same time limit. It excludes Pro,
image-generation, live and audio models. An explicit `GEMINI_MODEL` override
is validated and used without an automatic replacement. Key-permission and
quota failures do not trigger a model switch. When Google identifies an
unsupported schema format, or returns its exact generic invalid-argument
response, the reader makes one compatibility attempt in JSON mode.
The same strict server validation and source checks apply to either format.
Unused top-level response metadata is discarded; individual medication fields,
uncertainty markers and supporting source text retain their strict checks.
The server rejects unconsented requests before contacting Google. It bounds the request time and
response size, validates extracted fields, and leaves uncertain instructions
empty. A quota or connection error offers a retry; the app does not activate a
paid provider or silently switch providers. Free availability depends on the
Google account's current limits and terms.

The app does not retain uploaded image files. When the optional reader is
selected, the named provider's processing and retention terms apply to its copy. Draft
text and source lines use the existing encrypted application storage until
confirmation, when the draft extraction is removed.

## Scheduling checks

PRN/SOS, alternate-day or weekly courses, unequal per-dose patterns and
ambiguous eye-direction instructions cannot be converted into the app's
fixed-dose daily schedule. Explicit hourly courses must keep their interval
across midnight. Frequency and clock-time counts must agree. These checks run
in the API as well as the review screen.

Automatic plans also stop on explicit start-date directives, tapering, staged
dose changes and conditional instructions such as “if needed.” These require a
separate checked plan; the app does not infer a new start date or flatten dose
changes into one fixed amount. Whole-document instructions are checked as well
as individual medication lines.

Each image can contain up to 15 medications. Larger lists are rejected with a
request to scan one prescription or section at a time; no rows are silently
left out of an automatic plan.

Each extracted item has a stable candidate identifier so correcting a medicine
name keeps it linked to its source instructions. Confirmation validates the
entire prescription before storing medication records or doses.

## Verification

Regression tests cover the parser, real OCR on fictional printed cards, image
limits and worker timeout, source linkage, review enforcement, daily scheduling,
provider consent, mocked vision responses and browser upload/review flows.
The production vision integration passed an actual provider test on 25 October
2026 using `gemini-flash-lite-latest`: two medications from a generated blue
cursive-style image matched their fictional reference, and confirmation created
13 scheduled doses. A second image kept omitted clock times and duration blank.
These functional checks and mocked tests do not measure real physician
handwriting accuracy. No real prescription or patient record is committed as a
test fixture. See [validation results](VALIDATION.md#current-verification--25-october-2026).

A comparison using the same 20 generated printed cards and bundled Tesseract.js
improved exact matches across the five medication fields from 82/100 to 87/100;
complete-card matches improved from 14/20 to 15/20. The two-concurrent-request
batch took 5.68 seconds before and 14.84 seconds after the change. One test
image is completely white. These are synthetic printed-card results, not a
handwriting or clinical validation.
