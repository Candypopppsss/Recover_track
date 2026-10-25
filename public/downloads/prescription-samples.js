const MAX_IMAGE_BYTES = 6 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 35_000;
const ZIP_NAME = "RecoverTrack_Prescription_Samples.zip";

const samples = Object.freeze([
  {
    name: "01_blue_ink_app_test.jpg",
    url: "https://raw.githubusercontent.com/sski11santanu/handwritten-medical-prescription-reader-llm/main/temp.jpg",
  },
  {
    name: "02_cursive_training_form.jpg",
    url: "https://raw.githubusercontent.com/djdhar/Handwritten-and-Printed-Text-Classification-in-Doctors-Prescription/master/sample12.jpg",
  },
  {
    name: "03_clear_fixed_course.png",
    url: "/downloads/prescription-samples/03_clear_fixed_course.png",
  },
  {
    name: "04_no_written_end_date.png",
    url: "/downloads/prescription-samples/04_no_written_end_date.png",
  },
]);

const readme = `RECOVERTRACK PRESCRIPTION DEMO SAMPLES

The two handwritten examples are downloaded by your browser directly from
their original public sources, without changing the image bytes:

01_blue_ink_app_test.jpg
Blue-ink note headed "For App Purpose". This external example has not been
validated as a successful RecoverTrack OCR case.
https://github.com/sski11santanu/handwritten-medical-prescription-reader-llm/blob/main/temp.jpg
https://raw.githubusercontent.com/sski11santanu/handwritten-medical-prescription-reader-llm/main/temp.jpg

02_cursive_training_form.jpg
DOD-style cursive training example with apparent placeholder identities such
as John R. Doe and U.S.S. Neverforgotten. Its compounded-liquid instructions
make it a challenging handwriting example rather than a simple tablet course.
https://github.com/djdhar/Handwritten-and-Printed-Text-Classification-in-Doctors-Prescription/blob/master/sample12.jpg
https://raw.githubusercontent.com/djdhar/Handwritten-and-Printed-Text-Classification-in-Doctors-Prescription/master/sample12.jpg

No explicit reuse licences were located for these two third-party images.
Their public availability does not establish permission to republish them.
Retain the source attribution and check reuse rights before redistribution.

03_clear_fixed_course.png
Computer-rendered cursive-style fictional software-test card, NOT human
handwriting. Reference fields:
MED-A | 10 mg | 1 tab | BID | 08:00,20:00 | 5 days
MED-B | 5 mg | 2 caps | QD | 21:00 | 3 days

04_no_written_end_date.png
Computer-rendered cursive-style fictional software-test card, NOT human
handwriting. Reference fields:
MED-VIS-A | 10 mg | 1 tablet | BID | 08:00,20:00 | no written end date
MED-VIS-B | 5 mg | 2 capsules | QD | 21:00 | no written end date
Use explicit ongoing-reminder confirmation; do not invent a treatment length.

The synthetic cards were created for RecoverTrack software testing. Their
fictional medication identifiers and instructions are not prescriptions to
follow. Keep synthetic and handwritten results separate in your evaluation.
Check every extracted field against its image before confirming a schedule.
`;

const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  let crc = value;
  for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  return crc >>> 0;
});

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff];
  return (crc ^ 0xffffffff) >>> 0;
}

/** Create a small, uncompressed ZIP without changing the supplied bytes. */
export function makeZip(files, date = new Date()) {
  if (!Array.isArray(files) || !files.length || files.length > 20) throw new Error("Invalid download file list.");
  const encoder = new TextEncoder();
  const names = new Set();
  const entries = files.map(({ name, bytes }) => {
    if (typeof name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,100}$/.test(name) || name.includes("..") || names.has(name))
      throw new Error("Invalid download filename.");
    if (!(bytes instanceof Uint8Array) || bytes.length > MAX_IMAGE_BYTES)
      throw new Error("Invalid download file size.");
    names.add(name);
    return { name: encoder.encode(name), bytes, checksum: crc32(bytes) };
  });
  const contentLength = entries.reduce((total, entry) => total + 30 + entry.name.length + entry.bytes.length, 0);
  const directoryLength = entries.reduce((total, entry) => total + 46 + entry.name.length, 0);
  const result = new Uint8Array(contentLength + directoryLength + 22);
  const view = new DataView(result.buffer);
  const year = Math.min(2107, Math.max(1980, date.getFullYear()));
  const dosDate = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  let offset = 0;
  for (const entry of entries) {
    entry.offset = offset;
    view.setUint32(offset, 0x04034b50, true);
    view.setUint16(offset + 4, 20, true);
    view.setUint16(offset + 6, 0x0800, true);
    view.setUint16(offset + 10, dosTime, true);
    view.setUint16(offset + 12, dosDate, true);
    view.setUint32(offset + 14, entry.checksum, true);
    view.setUint32(offset + 18, entry.bytes.length, true);
    view.setUint32(offset + 22, entry.bytes.length, true);
    view.setUint16(offset + 26, entry.name.length, true);
    result.set(entry.name, offset + 30);
    result.set(entry.bytes, offset + 30 + entry.name.length);
    offset += 30 + entry.name.length + entry.bytes.length;
  }
  for (const entry of entries) {
    view.setUint32(offset, 0x02014b50, true);
    view.setUint16(offset + 4, 20, true);
    view.setUint16(offset + 6, 20, true);
    view.setUint16(offset + 8, 0x0800, true);
    view.setUint16(offset + 12, dosTime, true);
    view.setUint16(offset + 14, dosDate, true);
    view.setUint32(offset + 16, entry.checksum, true);
    view.setUint32(offset + 20, entry.bytes.length, true);
    view.setUint32(offset + 24, entry.bytes.length, true);
    view.setUint16(offset + 28, entry.name.length, true);
    view.setUint32(offset + 42, entry.offset, true);
    result.set(entry.name, offset + 46);
    offset += 46 + entry.name.length;
  }
  view.setUint32(offset, 0x06054b50, true);
  view.setUint16(offset + 8, entries.length, true);
  view.setUint16(offset + 10, entries.length, true);
  view.setUint32(offset + 12, directoryLength, true);
  view.setUint32(offset + 16, contentLength, true);
  return result;
}

async function downloadImage(sample, signal) {
  const response = await fetch(sample.url, { signal, credentials: "omit" });
  if (!response.ok) throw new Error(`Could not download ${sample.name} (HTTP ${response.status}). Use its individual image link or try again.`);
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_IMAGE_BYTES)
    throw new Error(`${sample.name} exceeds the 6 MB download limit. Use its individual image link.`);
  if (!response.body?.getReader) throw new Error("This browser cannot prepare the ZIP. Use the individual image links below.");
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_IMAGE_BYTES) {
        await reader.cancel();
        throw new Error(`${sample.name} exceeds the 6 MB download limit. Use its individual image link.`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  const png = [137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => bytes[index] === byte);
  const jpeg = bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  if (!(sample.name.endsWith(".png") ? png : jpeg))
    throw new Error(`${sample.name} did not return a valid image. Try again or use its individual source link.`);
  return { name: sample.name, bytes };
}

const button = typeof document === "undefined" ? null : document.getElementById("download-all");
const status = typeof document === "undefined" ? null : document.getElementById("download-status");
if (button && status) {
  let busy = false;
  button.addEventListener("click", async () => {
    if (busy) return;
    busy = true;
    const originalLabel = button.textContent;
    button.disabled = true;
    button.textContent = "Preparing download…";
    status.textContent = "Downloading four images from their sources…";
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
    try {
      const files = await Promise.all(samples.map(sample => downloadImage(sample, controller.signal)));
      files.push({ name: "README.txt", bytes: new TextEncoder().encode(readme) });
      const url = URL.createObjectURL(new Blob([makeZip(files)], { type: "application/zip" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = ZIP_NAME;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
      status.textContent = "Your ZIP is ready. Check your browser’s downloads, then extract the images.";
    } catch (error) {
      const timedOut = controller.signal.aborted;
      controller.abort();
      status.textContent = timedOut
        ? "The download timed out. Try again, or use the individual image links below."
        : error instanceof TypeError
          ? "One image source could not be reached. Try again, or open the individual image links below."
          : error instanceof Error ? error.message : "The download could not be prepared. Please try again.";
    } finally {
      clearTimeout(timeout);
      busy = false;
      button.disabled = false;
      button.textContent = originalLabel;
    }
  });
}
