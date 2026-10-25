# Testing

Run from the repository root after `bash scripts/setup.sh`:

```bash
npm run typecheck
npm test
.venv/bin/python -m unittest discover -s services/intelligence -p 'test_*.py'
npm run test:e2e
npm run build
```

Playwright starts the development stack if one is not running. It uses system Chromium when available; other hosts may need `npx playwright install chromium` and browser OS dependencies. CI runs these suites and retains browser traces/screenshots on failure.

## Historical verification

| Suite | Cases | Coverage |
| --- | ---: | --- |
| Node | 57 | API access, review gates, scheduling/timezones, bounded schedule pages, consent, invitations, persistence, secret guards, PostgreSQL TLS, deployment configuration and Node OCR/Python parity. |
| MongoDB 8 | 10 | Encrypted persistence, separate-instance registration and mutation protection, consent revocation, and the Vercel handler with real OCR. |
| PostgreSQL 17 | 9 | Encrypted persistence, transaction rollback, concurrent instances, household permissions, consent, stable key requirements and the Vercel handler with real OCR. |
| Python | 21 | OCR/parser validation, service authorization and attention-rule boundaries. |
| Browser | 17 | Public homepage without API requests or embedded auth forms, separate sign-in/register/demo pages, legacy access-link handling, return destinations, delayed-session races, responsive layouts, auth recovery, invitations, OCR review, medication management, check-ins, settings, exports, full 90-day scheduling and local deployment key generation. |

Earlier verification runs passed **114 cases: 57 Node, 10 MongoDB, 9 PostgreSQL, 21 Python and 17 browser scenarios**. These are historical counts, not the current suite totals. That homepage/auth-routing revision passed all 57 Node tests, the full 17-case browser suite and the production build, with no failures or skipped browser cases. Its browser run used the local SQLite/Python development stack, not a hosted production database. The storage/intelligence implementation previously passed all 10 MongoDB, 9 PostgreSQL and 21 Python tests; the earlier 12 application browser scenarios also passed against a disposable PostgreSQL database. The production dependency audit passed in that verification.

The public-page checks cover a healthy, scrollable homepage when every API request would fail, a separate sign-in destination, refreshing deep links, returning to a requested workspace page, and keeping the homepage public while signed in. Authentication checks include retaining entered credentials after an outage, rejecting malformed responses, discarding a stale unauthorized session response after successful authentication, and signing out to the homepage. The key helper verifies canonical key generation, explicit clipboard copying, denied-clipboard fallback, no network/storage writes and clearing on exit/reload.

Run `npm run test:mongo` with `RECOVERTRACK_TEST_MONGODB_URI` pointing to a disposable MongoDB 8 server. This separate suite uses random test databases and deletes them afterward; missing connection settings cause a failure rather than a skipped run. CI runs it with a loopback-only MongoDB service. Storage-only cases use OCR fixtures; the Vercel integration case invokes the actual bundled Node OCR engine.

Run `npm run test:postgres` with `RECOVERTRACK_TEST_POSTGRES_URL` pointing to a disposable PostgreSQL server whose test user can create databases. This suite creates and removes random databases. CI uses PostgreSQL 17 on loopback. Local SQLite fixtures explicitly disable hosted adapters; dedicated MongoDB tests disable PostgreSQL selection.

Managed Atlas connectivity, external delivery, production TLS/MFA and clinical outcomes are not covered by these suites.

## Current verification — 25 October 2026

The ongoing-reminder update passed **165 Node tests**, **26 browser scenarios** and **21 Python tests**: **212 automated checks** in total. The production build also passed. New cases distinguish a verified absent end date from unreadable or unsupported durations, require explicit reminder acceptance, preserve a null treatment duration, renew a bounded calendar without duplicate doses, preserve checked history, and exercise pause/resume/archive and app-processing consent. Conflicting document-wide course instructions cannot be relabeled as absent end dates. Activation cutoffs exclude doses before enrollment. Confirmation opens the calendar at the first new dose. Earlier regressions still cover source-derived confirmation, household access, timezone changes, provider compatibility and rejection of oversized medication/time lists without silently dropping entries.

An actual fictional image upload in the browser prepared a schedule without opening medication text fields, confirmed it and displayed the new medication on the calendar. Browser cases also verified ongoing-reminder acceptance without typing, no invented course duration, and continued blocking of unreadable or unclassified duration fields. Manual entry remains optional. Earlier desktop/mobile preview checks at 1440 and 390 pixels found no modal overflow.

The ongoing-reminder production deployment passed live checks with actual image uploads through both built-in OCR and the consented `gemini-flash-lite-latest` reader. A legible fictional undated prescription created two reminder records with null treatment durations and 88 future reminders in its initial window; clock times before enrollment were excluded. A later seven-day calendar page generated the expected 21 reminders without duplicate IDs. Pause/resume/archive controlled future generation, an unreadable `for ? days` duration stayed blocked, and logout protected records. A generated blue cursive-style undated image also prepared and confirmed two ongoing reminder records. The public JavaScript and CSS matched the tested build. These are functional checks with fictional generated images, not physician-handwriting or clinical validation.

Earlier live checks at [recovertrack-pink.vercel.app](https://recovertrack-pink.vercel.app/) confirmed HTTP 200 readiness with encrypted PostgreSQL storage, registration, authenticated sessions and actual built-in OCR on a fictional prescription. Extraction created a draft without scheduling medication. Unreviewed confirmation was rejected; reviewed confirmation created two medication courses and eight doses. Reloading restored the saved records, and logout protected them from an anonymous request. No real patient data was used in these checks.

The earlier scan-first deployment also passed a combined live check with both readers. A consented cursive-style image produced a complete two-course plan with 13 doses; confirming it required no typed medication fields. A second image with no written course duration remained blocked in that revision, before explicit ongoing-reminder support. Built-in OCR then prepared two further courses with eight doses using explicitly accepted reminder preferences. All four courses and 21 doses persisted. Unreviewed requests, client-supplied medication overrides, duplicate confirmation and anonymous record access were rejected. The public JavaScript and CSS matched the tested production build. Unused outer provider metadata is ignored, while medication schemas and source checks remain strict.

The Google key is configured privately as a Sensitive environment variable. The original Google model returned HTTP 404, and its replacement rejected the HTTP schema format. Bounded model discovery and JSON compatibility resolved both failures without changing the server's medication validation or review gate.

A live, consented request using `gemini-flash-lite-latest` extracted two medications from a generated blue cursive-style prescription in **3.97 seconds**. Names, strengths, amounts, BID/QD frequencies, explicit clock times and written durations matched the fictional reference. Unreviewed confirmation was rejected; reviewed confirmation created **two courses and 13 doses**, which persisted after reload. A separate fictional image omitted clock times and duration; those fields remained blank and no extra schedule was created. Logout restored anonymous access rejection. These are functional tests with generated images, not validation of actual physician handwriting or clinical accuracy. No real patient data was submitted and no paid plan was enabled.

## Vercel function verification

The Node adapter matches 89 attention-rule and 24 parser reference cases generated from the Python implementation. Its tests also exercise actual OCR, image validation, authorization and limits.

Vercel handler integrations use real MongoDB 8 or PostgreSQL 17 and actual OCR. They check secure session cookies, mandatory prescription review, same-origin request protection, encrypted payloads and records restored through a fresh function instance. PostgreSQL tests also inject failures to verify account and regimen writes roll back atomically. Missing storage/key settings fail closed; initialization and request-time errors do not log private connection details. Readiness detects a database outage after initialization without requiring a valid session.

Vercel's `@vercel/node` 27.0.1 builder traced the function for Node.js 24. The PostgreSQL-enabled materialized bundle contained 969 paths and occupied about 114 MB, including worker, WASM, English language data and native image processing. Eight isolated package checks verified readiness, secure registration, real OCR, mandatory review, confirmed 90-day scheduling, a bounded final-week response, fresh-instance persistence and encrypted payloads. OCR took 664 ms in that local check. Private environment, data and provider/cache directories were absent from the function file list.

The packaging measurements above were local. An earlier public deployment served the frontend but returned HTTP 503 with `database_unreachable`; connecting Neon Free to Production and redeploying with the preserved encryption key resolved that failure. The current production readiness, authentication, built-in OCR and persistence checks are recorded above. Handwriting-provider activation is a separate check and is not implied by a healthy database or frontend.

## Docker verification

Both final images built with TLS verification enabled. Fourteen full-stack container checks passed, covering:

- Images exclude checked credential/config paths, local database records, runtime secrets and the build-only CA bundle.
- Compose validates; API and private Python/Tesseract start, and both Docker health checks become healthy.
- The production frontend/assets, protected state, Secure/HttpOnly session cookie and private attention service work.
- A real fictional prescription upload invokes Tesseract; unreviewed confirmation is rejected, reviewed confirmation creates five doses, and duplicate confirmation is rejected.
- Patient/clinician writes and cross-household access are rejected by the API.
- Removing and replacing the API container preserves its session, confirmed prescription, medication and doses through the named data volume and unchanged encryption key. Checked fixture names are absent from the stored ciphertext, and the supplied key is not written into the volume.

Only a temporary loopback port was published. All verification containers, networks and data volumes were removed afterward; built images remain local. The production overlay preserves loopback-only API access and private Python, and its Caddy configuration validates. No public host, domain, certificate issuance or external deployment was exercised. MongoDB, external notification delivery and clinical behavior remain outside these checks.

## Render container verification

The combined `Dockerfile.render` image passed 11 local container checks with a 512 MiB memory limit and no swap. These covered production assets, secure authentication, actual Tesseract OCR, mandatory review, duplicate/access rejection and records surviving container replacement. A fresh root-owned disk started successfully after the narrow ownership bootstrap; Node/Python ran as UID 10001, and the generated encryption key retained mode `0600` and survived replacement.

Peak memory during the original SQLite OCR scenario was 147,214,336 bytes (about 140.4 MiB), with no OOM termination. This measures the tested scenario, not production load capacity. The temporary containers, volume and bind directory were removed. The current Blueprint passes Render's [published JSON schema](https://render.com/schema/render.yaml.json) with `plan: free` and no disk. Account-specific resource creation and a public deployment still require hosting-account access.

## Free profile verification

Seven additional container checks passed with **0.1 CPU, 512 MiB RAM and no swap**, using MongoDB 8 outside the API container and a stable environment encryption key. Actual Tesseract extraction took 6.093 seconds. Startup took 41.283 seconds and replacement took 39.351 seconds, including Docker creation/readiness. Peak memory was 161,554,432 bytes (about 154.1 MiB), with no OOM termination.

The replacement discarded the entire API container and `.data` directory. The account, session, confirmed prescription, medication and five doses remained accessible through MongoDB; no local key, SQLite database or uploaded image was needed. All temporary API/MongoDB containers, networks and test data were removed. This tests one fictional card locally; managed Atlas authentication/networking, Render cold starts and production load remain unverified until actual hosting accounts are connected.

## OCR evaluation

Run `.venv/bin/python scripts/evaluate-ocr.py`. The generated printed-card test matched all five fields on **13/20 cases** before review. [Per-field and per-case results](OCR_EVALUATION.md) include the failures. This does not measure handwriting accuracy or human correction time.

## Human review study — pending

The proposed study uses the [20 reference cases](../tests/ocr/references.json): ten clear and ten difficult variants. Five volunteers review four cases each. Independently check the reference fields, counterbalance manual/app order, and include failed reads and retakes.

Measure drug, strength, dose, frequency and duration before and after review. Time correction from draft display to confirmation; report median and P90. The pass rule requires **all fields correct after review and every case below 30 seconds**. Also measure complete setup time, including reminders. These human-study targets have not been tested.

## Manual release checks

- Verify unreviewed drafts cannot schedule doses and repeated confirmation cannot duplicate them.
- Check timezone, duration and explicit dose times against the reviewed plan.
- Verify shared access and consent revocation from a second account.
- Stop Python and confirm manual entry remains available while OCR/attention report unavailability.
- Restore a backup with its key and verify records, sessions and history.

Deployment checks are listed in [DEPLOYMENT.md](DEPLOYMENT.md).
