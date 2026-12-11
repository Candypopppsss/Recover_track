import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import sharp from "sharp";
import { visionConfigured, readPrescriptionVision, PrescriptionVisionError } from "../server/prescription-vision.mjs";

const bytes = await readFile(new URL("./fixtures/prescription-test.png", import.meta.url));
const key = "fictional-test-only";
const baseMedicine = (overrides = {}) => ({
  name: "MED-A", strength: "10 mg", dose: "1 tab", frequency: "BID", instructions: "after food",
  times: ["08:00", "20:00"], durationDays: 5,
  sourceText: "MED-A 10 mg 1 tab BID at 8 AM and 8 PM for 5 days after food",
  uncertainFields: [], ...overrides,
});
function mockReader(medicine = baseMedicine(), inspect = () => {}) {
  const text = medicine.sourceText;
  return async (url, options) => {
    inspect(url, options);
    return Response.json({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify({ text, medications: [medicine] }) }] } }] });
  };
}
const call = (options = {}) => readPrescriptionVision(bytes, { apiKey: key, mimeType: "image/png", ...options });

test("vision reader does not contact any service without an explicitly configured key", async () => {
  assert.equal(visionConfigured({}), false);
  assert.equal(visionConfigured({ GEMINI_API_KEY: " " }), false);
  assert.equal(visionConfigured({ GEMINI_API_KEY: key }), true);
  await assert.rejects(call({ apiKey: "", fetchImpl: () => assert.fail("network must not be called") }), { status: 503 });
});

test("saved sensitive-variable spelling works without copying the key and canonical spelling takes precedence", async () => {
  assert.equal(visionConfigured({ Gemini_API_Key: key }), true);
  assert.equal(visionConfigured({ Gemini_API_Key: " " }), false);
  assert.equal(visionConfigured({ GEMINI_API_KEY: " ", Gemini_API_Key: key }), true);
  const saved = { GEMINI_API_KEY: process.env.GEMINI_API_KEY, Gemini_API_Key: process.env.Gemini_API_Key };
  try {
    delete process.env.GEMINI_API_KEY;
    process.env.Gemini_API_Key = key;
    await readPrescriptionVision(bytes, { mimeType: "image/png", fetchImpl: mockReader(baseMedicine(), (_url, options) => {
      assert.equal(options.headers["x-goog-api-key"], key);
    }) });
    process.env.GEMINI_API_KEY = "canonical-test";
    await readPrescriptionVision(bytes, { mimeType: "image/png", fetchImpl: mockReader(baseMedicine(), (_url, options) => {
      assert.equal(options.headers["x-goog-api-key"], "canonical-test");
    }) });
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("vision request pins HTTPS model, keeps key out of URL, and treats image text as untrusted data", async () => {
  const result = await call({ fetchImpl: mockReader(baseMedicine(), (url, options) => {
    assert.equal(url, "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent");
    assert.ok(!url.includes(key));
    assert.equal(options.headers["x-goog-api-key"], key);
    const body = JSON.parse(options.body);
    assert.match(body.systemInstruction.parts[0].text, /untrusted document data/);
    assert.match(body.systemInstruction.parts[0].text, /Never infer a usual dose or course length/);
    assert.equal(body.generationConfig.responseMimeType, "application/json");
    assert.equal(body.generationConfig.temperature, undefined);
    assert.equal(body.generationConfig.thinkingConfig, undefined);
    assert.equal(body.contents[0].parts[1].inlineData.data, bytes.toString("base64"));
    assert.equal(body.contents[0].parts[1].inlineData.mimeType, "image/png");
  }) });
  assert.equal(result.engine, "gemini-3.5-flash-lite");
  assert.equal(result.confidenceScore, null);
  assert.equal(result.medications[0].reviewRequired, true);
  assert.equal(result.medications[0].name, "MED-A");
  assert.deepEqual(result.medications[0].times, ["08:00", "20:00"]);
  assert.equal(result.medications[0].durationDays, 5);
});

test("missing clock time and course duration stay absent rather than using typical values", async () => {
  const medicine = baseMedicine({ sourceText: "MED-A 10 mg 1 tab BID", instructions: null, times: [], durationDays: null });
  const result = await call({ fetchImpl: mockReader(medicine) });
  assert.deepEqual(result.medications[0].times, []);
  assert.equal(result.medications[0].durationDays, null);
  assert.ok(result.medications[0].uncertainFields.includes("times"));
  assert.ok(result.medications[0].uncertainFields.includes("durationDays"));
  assert.equal(result.medications[0].durationStatus, "unclear");
});

test("vision distinguishes a legible absent end date without inventing treatment duration", async () => {
  const medicine = baseMedicine({ sourceText: "MED-A 10 mg 1 tab BID", instructions: null,
    times: [], durationDays: null, durationStatus: "not_written", uncertainFields: ["durationDays"] });
  const result = await call({ fetchImpl: mockReader(medicine, (_url, options) => {
    const body = JSON.parse(options.body);
    assert.match(body.systemInstruction.parts[0].text, /cropped or incomplete instructions/);
    assert.ok(body.generationConfig.responseSchema.properties.medications.items.required.includes("durationStatus"));
  }) });
  assert.equal(result.medications[0].durationDays, null);
  assert.equal(result.medications[0].durationStatus, "not_written");
  assert.equal(result.medications[0].reviewRequired, true);
});

test("unreadable, unsupported, contradictory or ungrounded duration status cannot enable undated reminders", async () => {
  for (const changes of [
    { sourceText: "MED-A 10 mg 1 tab BID for [unclear] days", durationStatus: "not_written", durationDays: null },
    { sourceText: "MED-A 10 mg 1 tab BID for 180 days", durationStatus: "not_written", durationDays: null },
    { sourceText: "MED-A 10 mg 1 tab BID for seven days", durationStatus: "not_written", durationDays: null },
    { sourceText: "MED-A 10 mg 1 tab BID", durationStatus: "unclear", durationDays: null },
    { sourceText: "MED-A 10 mg 1 tab BID for 5 days", durationStatus: "not_written", durationDays: 5 },
  ]) {
    const result = await call({ fetchImpl: mockReader(baseMedicine({ instructions: null, times: [], ...changes })) });
    assert.equal(result.medications[0].durationStatus, "unclear", changes.sourceText);
    assert.equal(result.medications[0].durationDays, null);
  }
  const medication = baseMedicine({ instructions: null, times: [], durationDays: null, durationStatus: "not_written" });
  const result = await call({ fetchImpl: async () => Response.json({ candidates: [{ finishReason: "STOP", content: { parts: [{
    text: JSON.stringify({ text: "NO MEDICATION SOURCE", medications: [medication] }),
  }] } }] }) });
  assert.equal(result.medications[0].durationStatus, "unclear");
});

test("unused response-wrapper fields cannot override validated medication data or required review", async () => {
  const medicine=baseMedicine({uncertainFields:["dose"]});
  const result=await call({fetchImpl:async()=>Response.json({candidates:[{finishReason:"STOP",content:{parts:[{text:JSON.stringify({
    text:medicine.sourceText,medications:[medicine],confidence:0.99,reviewRequired:false,
    medicationOverride:{name:"IGNORE-ME",dose:"99 tablets"},
  })}]}}]})});
  assert.equal(result.medications[0].name,"MED-A");
  assert.equal(result.medications[0].dose,"");
  assert.equal(result.medications[0].reviewRequired,true);
  assert.equal(result.confidenceScore,null);
  assert.equal("medicationOverride" in result,false);
});

test("extra wrapper metadata never relaxes clinical field types or medication source checks", async () => {
  await assert.rejects(call({fetchImpl:async()=>Response.json({candidates:[{finishReason:"STOP",content:{parts:[{text:JSON.stringify({
    text:baseMedicine().sourceText,medications:[baseMedicine({durationDays:200})],extraMetadata:true,
  })}]}}]})}),{status:502});
});

test("values unsupported by the copied source and explicitly uncertain fields are blanked", async () => {
  const medicine = baseMedicine({ name: "FAMILIAR-BRAND", strength: "100 mg", dose: "2 tabs", times: ["09:00"], durationDays: 30, uncertainFields: ["frequency"] });
  const result = await call({ fetchImpl: mockReader(medicine) });
  const med = result.medications[0];
  assert.equal(med.name, ""); assert.equal(med.strength, ""); assert.equal(med.dose, "");
  assert.equal(med.frequency, ""); assert.deepEqual(med.times, []); assert.equal(med.durationDays, null);
});

test("as-needed, alternate-day and OD eye directions never become a fixed daily schedule", async () => {
  for (const frequency of ["PRN", "SOS", "QOD", "OD eye drops"]) {
    const sourceText = `MED-A 10 mg 1 tab ${frequency} at 8 AM for 5 days`;
    const medicine = baseMedicine({ sourceText, frequency, instructions: null, times: ["08:00"] });
    const result = await call({ fetchImpl: mockReader(medicine) });
    assert.deepEqual(result.medications[0].times, [], frequency);
  }
});

test("explicit weeks can be normalized but medication strength cannot be used as duration", async () => {
  const medicine = baseMedicine({ sourceText: "MED-A 10 mg 1 tab BID for 2 weeks", durationDays: 14, times: [], instructions: null });
  const result = await call({ fetchImpl: mockReader(medicine) });
  assert.equal(result.medications[0].durationDays, 14);
});

test("numeric evidence preserves differences between fractions, ranges and decimals", async () => {
  for (const sourceDose of ["1-2 tablet", "1.2 tablet"]) {
    const medicine = baseMedicine({ sourceText: `MED-A 10 mg ${sourceDose} BID for 5 days`, dose: "1/2 tablet", times: [], instructions: null });
    const result = await call({ fetchImpl: mockReader(medicine) });
    assert.equal(result.medications[0].dose, "", sourceDose);
  }
  for (const sourceDuration of ["1/2 day", "1.2 day", "1-2 days"]) {
    const medicine = baseMedicine({ sourceText: `MED-A 10 mg 1 tab BID for ${sourceDuration}`, durationDays: 2, times: [], instructions: null });
    const result = await call({ fetchImpl: mockReader(medicine) });
    assert.equal(result.medications[0].durationDays, null, sourceDuration);
  }
});

test("provider errors and invalid responses never expose provider body or exception details", async () => {
  const sensitive = "provider-private-debug-value";
  for (const fetchImpl of [
    async () => new Response(sensitive, { status: 401 }),
    async () => { throw new Error(sensitive); },
    async () => new Response(sensitive),
    async () => Response.json({ candidates: [{ finishReason: "MAX_TOKENS" }] }),
  ]) {
    await assert.rejects(call({ fetchImpl }), (error) => {
      assert.ok(error instanceof PrescriptionVisionError);
      assert.ok(!error.message.includes(sensitive));
      assert.ok(!error.message.includes(key));
      return true;
    });
  }
  await assert.rejects(call({ fetchImpl: async () => new Response("", { status: 429 }) }), { status: 503 });
});

test("provider diagnostics distinguish connection failures without exposing raw errors", async (t) => {
  const logs=[];
  t.mock.method(console,"warn",message=>logs.push(message));
  for(const [status,reason,message] of [
    [400,"API_KEY_INVALID",/rejected.*API key/],
    [403,"PERMISSION_DENIED",/API permissions/],
    [404,"NOT_FOUND",/model is unavailable/],
    [400,"INVALID_ARGUMENT",/request configuration/],
  ]) {
    await assert.rejects(call({model:"gemini-2.5-flash",fetchImpl:async()=>Response.json({error:{status:reason==="API_KEY_INVALID"?"INVALID_ARGUMENT":reason,message:"private-provider-diagnostic",details:[{reason}]}},{status})}),error=>{
      assert.match(error.message,message);
      assert.ok(!error.message.includes("private-provider-diagnostic"));
      return true;
    });
  }
  assert.ok(logs.every(message=>!message.includes("private-provider-diagnostic") && !message.includes(key)));
});

test("retired default discovers an available Flash model, retries once and caches per key", async () => {
  const requests = [];
  const success = mockReader();
  const fetchImpl = async (url, options) => {
    requests.push({ url, options });
    assert.ok(url.startsWith("https://generativelanguage.googleapis.com/v1beta/"));
    assert.ok(!url.includes(key));
    if (options.method === "GET") return Response.json({ models: [
      { name: "models/gemini-3-pro", supportedGenerationMethods: ["generateContent"] },
      { name: "models/gemini-2.5-flash-image", supportedGenerationMethods: ["generateContent"] },
      { name: "models/gemini-2.5-flash-live", supportedGenerationMethods: ["generateContent"] },
      { name: "models/../../evil", supportedGenerationMethods: ["generateContent"] },
      { name: "https://evil.example/gemini-3-flash", supportedGenerationMethods: ["generateContent"] },
      { name: "models/gemini-3-flash-preview", supportedGenerationMethods: ["generateContent"] },
      { name: "models/gemini-2.5-flash-lite", supportedGenerationMethods: ["generateContent"] },
    ] });
    if (url.includes("/gemini-3.5-flash-lite:")) return new Response("", { status: 404 });
    assert.ok(url.endsWith("/gemini-3-flash-preview:generateContent"));
    assert.equal(JSON.parse(options.body).generationConfig.thinkingConfig, undefined);
    return success(url, options);
  };
  const result = await call({ fetchImpl });
  assert.equal(result.engine, "gemini-3-flash-preview");
  assert.equal(requests.length, 3);
  assert.equal(requests[1].url, "https://generativelanguage.googleapis.com/v1beta/models?pageSize=20");
  assert.equal(requests[1].options.headers["x-goog-api-key"], key);
  await call({ fetchImpl });
  assert.equal(requests.length, 4);
  assert.ok(requests[3].url.endsWith("/gemini-3-flash-preview:generateContent"));
  await call({ fetchImpl, apiKey: "other-test-project" });
  assert.equal(requests.length, 7);
  assert.ok(requests[4].url.endsWith("/gemini-3.5-flash-lite:generateContent"));
});

test("permission and quota errors never trigger model discovery or another generation", async (t) => {
  t.mock.method(console, "warn", () => {});
  for (const status of [401, 403, 429]) {
    let count = 0;
    await assert.rejects(call({ fetchImpl: async (_url, options) => {
      count++;
      assert.equal(options.method, "POST");
      return new Response("", { status });
    } }), { status: 503 });
    assert.equal(count, 1);
  }
});

test("explicit model overrides are validated and never silently replaced", async (t) => {
  t.mock.method(console, "warn", () => {});
  let count = 0;
  await assert.rejects(call({ model: "gemini-3-flash-preview", fetchImpl: async (url, options) => {
    count++;
    assert.ok(url.endsWith("/gemini-3-flash-preview:generateContent"));
    assert.equal(options.method, "POST");
    assert.equal(JSON.parse(options.body).generationConfig.thinkingConfig, undefined);
    return new Response("", { status: 404 });
  } }), { status: 503 });
  assert.equal(count, 1);
  for (const model of ["../../outside", "https://evil.example", "gemini-3-pro", "gemini-2.5-flash-image", "gemini-2.5-flash-live", "gemini-2.5-flash-tts"]) {
    await assert.rejects(call({ model, fetchImpl: () => assert.fail("invalid model must not contact provider") }), { status: 503 });
  }
});

test("model discovery is limited to three bounded pages and ignores unsupported model types", async () => {
  let pages = 0;
  await assert.rejects(call({ fetchImpl: async (_url, options) => {
    if (options.method === "POST") return new Response("", { status: 404 });
    pages++;
    return Response.json({ models: [
      { name: "models/gemini-3-pro", supportedGenerationMethods: ["generateContent"] },
      { name: "models/gemini-3-flash-preview", supportedGenerationMethods: ["embedContent"] },
      { name: "models/gemini-2.5-flash-native-audio", supportedGenerationMethods: ["generateContent"] },
    ], nextPageToken: `page-${pages}` });
  } }), { status: 503 });
  assert.equal(pages, 3);
  await assert.rejects(call({ fetchImpl: async (_url, options) => options.method === "POST" ? new Response("", { status: 404 }) : new Response("x".repeat(70_000)) }), { status: 502 });
});

test("a discovered latest Flash model is returned as the actual engine", async () => {
  const success = mockReader();
  const result = await call({ fetchImpl: async (url, options) => {
    if (options.method === "GET") return Response.json({ models: [
      { name: "models/gemini-3.1-flash-lite-preview", supportedGenerationMethods: ["generateContent"] },
      { name: "models/gemini-3-flash-preview", supportedGenerationMethods: ["generateContent"] },
    ] });
    if (url.includes("/gemini-3.5-flash-lite:")) return new Response("", { status: 404 });
    return success(url, options);
  } });
  assert.equal(result.engine, "gemini-3.1-flash-lite-preview");
});

test("discovery scans beyond old Lite models and selects the current version on later pages", async () => {
  let pages = 0;
  const success = mockReader();
  const result = await call({ fetchImpl: async (url, options) => {
    if (options.method === "GET") {
      pages++;
      return pages === 1 ? Response.json({ models: [{ name: "models/gemini-2.5-flash-lite", supportedGenerationMethods: ["generateContent"] }], nextPageToken: "next-page" }) : Response.json({ models: [{ name: "models/gemini-3.1-flash-lite-preview", supportedGenerationMethods: ["generateContent"] }] });
    }
    if (url.includes("/gemini-3.5-flash-lite:")) return new Response("", { status: 404 });
    assert.ok(url.endsWith("/gemini-3.1-flash-lite-preview:generateContent"));
    return success(url, options);
  } });
  assert.equal(pages, 2);
  assert.equal(result.engine, "gemini-3.1-flash-lite-preview");
});

test("a catalog model returning 404 can try one more current model without exceeding three generations", async (t) => {
  t.mock.method(console, "warn", () => {});
  const posts = [];
  const success = mockReader();
  const result = await call({ fetchImpl: async (url, options) => {
    if (options.method === "GET") return Response.json({ models: [
      { name: "models/gemini-2.5-flash-lite", supportedGenerationMethods: ["generateContent"] },
      { name: "models/gemini-3.1-flash-lite-preview", supportedGenerationMethods: ["generateContent"] },
      { name: "models/gemini-3-flash-preview", supportedGenerationMethods: ["generateContent"] },
    ] });
    posts.push(url);
    return url.includes("/gemini-3-flash-preview:") ? success(url, options) : new Response("", { status: 404 });
  } });
  assert.equal(posts.length, 3);
  assert.equal(result.engine, "gemini-3-flash-preview");
});

test("all model failures have a three-generation cap and only validated IDs reach diagnostics", async (t) => {
  const logs = [];
  t.mock.method(console, "warn", (line) => logs.push(line));
  let posts = 0;
  await assert.rejects(call({ fetchImpl: async (_url, options) => {
    if (options.method === "GET") return Response.json({ models: [
      { name: "models/gemini-3.1-flash-lite-preview", supportedGenerationMethods: ["generateContent"] },
      { name: "models/gemini-3-flash-preview", supportedGenerationMethods: ["generateContent"] },
      { name: "models/gemini-2.5-flash-lite", supportedGenerationMethods: ["generateContent"] },
      { name: "models/malicious-private-error", supportedGenerationMethods: ["generateContent"] },
    ] });
    posts++;
    return new Response("private-provider-response", { status: 404 });
  } }), { status: 503 });
  assert.equal(posts, 3);
  assert.ok(logs.some((line) => line.includes("available Flash catalog")));
  assert.ok(logs.every((line) => !line.includes("private-provider-response") && !line.includes("malicious-private-error") && !line.includes(key)));
});

test("quota and permission errors on a discovered model never cause another generation", async (t) => {
  t.mock.method(console, "warn", () => {});
  for (const status of [401,403,429]) {
    let posts = 0;
    await assert.rejects(call({ fetchImpl: async (_url, options) => {
      if (options.method === "GET") return Response.json({ models: [
        { name: "models/gemini-3.1-flash-lite-preview", supportedGenerationMethods: ["generateContent"] },
        { name: "models/gemini-3-flash-preview", supportedGenerationMethods: ["generateContent"] },
      ] });
      posts++;
      return new Response("", { status: posts === 1 ? 404 : status });
    } }), { status: 503 });
    assert.equal(posts, 2);
  }
});

test("an explicitly rejected HTTP schema retries once in JSON mode with the exact schema in the trusted prompt", async (t) => {
  const logs = [];
  t.mock.method(console, "warn", (line) => logs.push(line));
  const success = mockReader();
  let posts = 0;
  const result = await call({ fetchImpl: async (url, options) => {
    posts++;
    const body = JSON.parse(options.body);
    assert.equal(body.generationConfig.responseMimeType, "application/json");
    if (posts === 1) {
      assert.ok(body.generationConfig.responseSchema);
      return Response.json({ error: { status: "INVALID_ARGUMENT", message: `Unknown field response_schema nullable is unsupported; private-document ${key}` } }, { status: 400 });
    }
    assert.equal(body.generationConfig.responseSchema, undefined);
    const prompt = body.systemInstruction.parts[0].text;
    assert.match(prompt, /exact trusted schema/);
    const schema = JSON.parse(prompt.split("exact trusted schema:\n")[1]);
    assert.ok(schema.properties.medications.items.required.includes("sourceText"));
    assert.ok(schema.properties.medications.items.required.includes("uncertainFields"));
    assert.equal(body.contents[0].parts[1].inlineData.data, bytes.toString("base64"));
    return success(url, options);
  } });
  assert.equal(posts, 2);
  assert.equal(result.medications[0].reviewRequired, true);
  assert.ok(logs.some((line) => line.includes("schema_fields_unsupported")));
  assert.ok(logs.every((line) => !line.includes("private-document") && !line.includes(key)));
});

test("unknown, thinking, image, size, key and billing errors never trigger schema compatibility", async (t) => {
  const logs = [];
  t.mock.method(console, "warn", (line) => logs.push(line));
  for (const [message, reason, category] of [
    ["Unrecognized request configuration", "INVALID_ARGUMENT", "unknown"],
    ["Unknown thinking_config is unsupported", "INVALID_ARGUMENT", "thinking_config_unsupported"],
    ["Image format is not supported", "INVALID_ARGUMENT", "image_not_supported"],
    ["Request payload exceeds the size limit", "INVALID_ARGUMENT", "request_size"],
    ["Invalid response_schema", "API_KEY_INVALID", "schema_fields_unsupported"],
    ["Invalid response_schema", "BILLING_DISABLED", "schema_fields_unsupported"],
    ["API key invalid while processing response_schema", "INVALID_ARGUMENT", "unknown"],
    ["Billing permission denied for response_schema", "INVALID_ARGUMENT", "unknown"],
  ]) {
    let posts = 0;
    await assert.rejects(call({ fetchImpl: async () => {
      posts++;
      return Response.json({ error: { status: "INVALID_ARGUMENT", message: `${message}; private-error-detail`, details: [{ reason }] } }, { status: 400 });
    } }));
    assert.equal(posts, 1, message);
    assert.ok(logs.some((line) => line.includes(category)));
  }
  assert.ok(logs.every((line) => !line.includes("private-error-detail")));
});

test("JSON compatibility preserves strict clinical-field validation and only retries once", async (t) => {
  t.mock.method(console, "warn", () => {});
  for (const invalidResult of [false, true]) {
    let posts = 0;
    await assert.rejects(call({ fetchImpl: async (url, options) => {
      posts++;
      if (posts === 1 || !invalidResult) return Response.json({ error: { status: "INVALID_ARGUMENT", message: "Unknown responseSchema field" } }, { status: 400 });
      return mockReader(baseMedicine({ durationDays: 200 }))(url, options);
    } }), { status: 502 });
    assert.equal(posts, 2);
  }
});

test("model retries and the single JSON compatibility attempt share a four-generation cap", async (t) => {
  t.mock.method(console, "warn", () => {});
  let posts = 0;
  const success = mockReader();
  const result = await call({ fetchImpl: async (url, options) => {
    if (options.method === "GET") return Response.json({ models: [
      { name: "models/gemini-3.1-flash-lite-preview", supportedGenerationMethods: ["generateContent"] },
      { name: "models/gemini-3-flash-preview", supportedGenerationMethods: ["generateContent"] },
    ] });
    posts++;
    if (posts <= 2) return new Response("", { status: 404 });
    if (posts === 3) return Response.json({ error: { status: "INVALID_ARGUMENT", message: "response_schema enum is unsupported" } }, { status: 400 });
    assert.equal(JSON.parse(options.body).generationConfig.responseSchema, undefined);
    return success(url, options);
  } });
  assert.equal(posts, 4);
  assert.equal(result.engine, "gemini-3-flash-preview");
});

test("JSON compatibility retains the original shared timeout", async (t) => {
  t.mock.method(console, "warn", () => {});
  const keepingEventLoopAlive = setTimeout(() => {}, 1000);
  let posts = 0;
  try {
    await assert.rejects(call({ timeoutMs: 15, fetchImpl: async () => {
      posts++;
      if (posts === 1) return Response.json({ error: { status: "INVALID_ARGUMENT", message: "Unknown response_schema field" } }, { status: 400 });
      return new Promise(() => {});
    } }), { status: 504 });
    assert.equal(posts, 2);
  } finally { clearTimeout(keepingEventLoopAlive); }
});

test("only the exact generic INVALID_ARGUMENT message permits one JSON retry and caches that mode", async (t) => {
  t.mock.method(console, "warn", () => {});
  let posts = 0;
  const success = mockReader();
  const fetchImpl = async (url, options) => {
    posts++;
    const config = JSON.parse(options.body).generationConfig;
    if (posts === 1) {
      assert.ok(config.responseSchema);
      return Response.json({ error: { status: "INVALID_ARGUMENT", message: "Request contains an invalid argument." } }, { status: 400 });
    }
    assert.equal(config.responseSchema, undefined);
    assert.equal(config.responseMimeType, "application/json");
    return success(url, options);
  };
  await call({ fetchImpl });
  assert.equal(posts, 2);
  await call({ fetchImpl });
  assert.equal(posts, 3);
});

test("specific generic-looking messages and known key, billing and quota metadata do not retry", async (t) => {
  t.mock.method(console, "warn", () => {});
  for (const [message, reason] of [
    ["Request contains an invalid argument: temperature.", "INVALID_ARGUMENT"],
    ["Request contains an invalid argument.", "API_KEY_INVALID"],
    ["Request contains an invalid argument.", "BILLING_DISABLED"],
    ["Request contains an invalid argument.", "QUOTA_EXCEEDED"],
    ["Request contains an invalid argument.", "RESOURCE_EXHAUSTED"],
    ["Request contains an invalid argument.", "PERMISSION_DENIED"],
  ]) {
    let posts = 0;
    await assert.rejects(call({ fetchImpl: async () => {
      posts++;
      return Response.json({ error: { status: "INVALID_ARGUMENT", message, details: [{ reason: "INVALID_ARGUMENT" }, { reason }] } }, { status: 400 });
    } }));
    assert.equal(posts, 1, `${message} ${reason}`);
  }
});

test("field-violation diagnostics log validated request paths without any descriptions", async (t) => {
  const logs = [];
  t.mock.method(console, "warn", (line) => logs.push(line));
  await assert.rejects(call({ fetchImpl: async () => Response.json({ error: {
    status: "INVALID_ARGUMENT", message: "unclassified provider issue", details: [{ fieldViolations: [
      { field: "generation_config.response_schema.properties[medications].items", description: "private-patient-description" },
      { field: "contents[0].parts[1].inlineData.data", description: "private-image-description" },
      { field: "private-patient-field", description: "private-description" },
      { field: "contents[private patient]", description: "private-description" },
      { field: "contents.bad\nunsafe", description: "private-description" },
    ] }] },
  }, { status: 400 }) }));
  assert.ok(logs.some((line) => line.includes("generation_config.response_schema.properties[medications].items")));
  assert.ok(logs.some((line) => line.includes("contents[0].parts[1].inlineData.data")));
  assert.ok(logs.every((line) => !line.includes("private-") && !line.includes("private patient") && !line.includes("unsafe")));
});

test("oversized provider responses and invalid structured medication fields fail closed", async () => {
  await assert.rejects(call({ fetchImpl: async () => new Response("x".repeat(70_000)) }), { status: 502 });
  for (const medicine of [baseMedicine({ durationDays: 200 }), baseMedicine({ times: ["28:00"] }), baseMedicine({ uncertainFields: ["execute"] })]) {
    await assert.rejects(call({ fetchImpl: mockReader(medicine) }), { status: 502 });
  }
});

test("unknown Google validation hints redact the key and long request data in private logs", async (t) => {
  const logs=[];
  t.mock.method(console,"warn",message=>logs.push(message));
  const encodedData="QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=";
  await assert.rejects(call({fetchImpl:async()=>Response.json({error:{status:"INVALID_ARGUMENT",message:`Invalid value at contents.parts: ${key}; ${encodedData}`}},{status:400})}),{status:502});
  assert.ok(logs.some(message=>message.startsWith("Handwriting configuration hint: Invalid value at contents.parts:")));
  assert.ok(logs.every(message=>!message.includes(key)&&!message.includes(encodedData)));
});

test("vision operation has a bounded timeout even if a provider request does not resolve", async () => {
  const keepingEventLoopAlive = setTimeout(() => {}, 1000);
  try {
    await assert.rejects(call({ timeoutMs: 10, fetchImpl: async () => new Promise(() => {}) }), { status: 504 });
  } finally { clearTimeout(keepingEventLoopAlive); }
});

test("unsupported files are rejected before any provider call", async () => {
  await assert.rejects(call({ mimeType: "image/tiff", fetchImpl: () => assert.fail("network must not be called") }), { status: 415 });
  await assert.rejects(readPrescriptionVision(Buffer.alloc(4*1024*1024+1), { apiKey: key, mimeType: "image/png", fetchImpl: () => assert.fail("network must not be called") }), { status: 413 });
  await assert.rejects(readPrescriptionVision(Buffer.from("not an image"), { apiKey: key, mimeType: "image/png", fetchImpl: () => assert.fail("network must not be called") }), { status: 415 });
  const oversized = await sharp({ create: { width: 5000, height: 5000, channels: 3, background: "white" } }).png().toBuffer();
  await assert.rejects(readPrescriptionVision(oversized, { apiKey: key, mimeType: "image/png", fetchImpl: () => assert.fail("network must not be called") }), { status: 413 });
  const frames = Buffer.alloc(20 * 40 * 3, 255);
  frames.fill(0, 20 * 20 * 3);
  const animated = await sharp(frames, { raw: { width: 20, height: 40, channels: 3, pageHeight: 20 } }).webp({ loop: 0 }).toBuffer();
  await assert.rejects(readPrescriptionVision(animated, { apiKey: key, mimeType: "image/webp", fetchImpl: () => assert.fail("network must not be called") }), { status: 415 });
});
