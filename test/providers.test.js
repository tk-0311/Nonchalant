import test from "node:test";
import assert from "node:assert/strict";
import {
  generateText,
  ProviderError,
  validateCompatibleBaseUrl,
} from "../src/providers.js";

const key = "test-private-api-key";
const base = {
  adapter: "openai",
  apiKey: key,
  model: "ft:gpt-test:org:model",
  prompt: "Write a caption.",
  systemPrompt: "Be concise.",
};
const image = {
  mimeType: "image/png",
  base64: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString("base64"),
};
const json = (value, options) => new Response(JSON.stringify(value), options);

function responder(value, options) {
  const calls = [];
  return {
    calls,
    fetchImpl: async (url, init) => {
      calls.push({ url, ...init, payload: JSON.parse(init.body) });
      return json(value, options);
    },
  };
}

test("OpenAI uses the Responses endpoint, bounded tokens, no storage, and multimodal content", async () => {
  const mock = responder({
    status: "completed",
    id: "resp_123",
    output: [
      { type: "reasoning", summary: [] },
      {
        type: "message",
        content: [{ type: "output_text", text: " A caption. " }],
      },
    ],
    usage: { input_tokens: 20, output_tokens: 5 },
  });
  const result = await generateText({ ...base, image, temperature: 0 }, mock);
  assert.deepEqual(result, {
    text: "A caption.",
    usage: { inputTokens: 20, outputTokens: 5 },
    providerRequestId: "resp_123",
  });
  const call = mock.calls[0];
  assert.equal(call.url, "https://api.openai.com/v1/responses");
  assert.equal(call.headers.Authorization, `Bearer ${key}`);
  assert.equal(call.redirect, "manual");
  assert.equal(call.payload.store, false);
  assert.equal(call.payload.max_output_tokens, 4096);
  assert.equal(call.payload.temperature, 0);
  assert.equal(call.payload.instructions, "Be concise.");
  assert.equal(
    call.payload.input[0].content[1].image_url,
    `data:image/png;base64,${image.base64}`,
  );
  assert.ok(call.signal instanceof AbortSignal);
});

test("Anthropic uses the current version and reads only text content", async () => {
  const mock = responder(
    {
      stop_reason: "end_turn",
      content: [
        { type: "thinking", thinking: "Private reasoning" },
        { type: "text", text: "Claude caption" },
      ],
      usage: { input_tokens: 12, output_tokens: 4 },
    },
    { headers: { "request-id": "req_456" } },
  );
  const result = await generateText(
    { ...base, adapter: "anthropic", model: "claude-test", image },
    mock,
  );
  assert.equal(mock.calls[0].url, "https://api.anthropic.com/v1/messages");
  assert.equal(mock.calls[0].headers["anthropic-version"], "2026-10-21");
  assert.equal(
    mock.calls[0].payload.messages[0].content[0].source.media_type,
    "image/png",
  );
  assert.equal(result.text, "Claude caption");
  assert.equal(result.providerRequestId, "req_456");
  assert.equal("temperature" in mock.calls[0].payload, false);
  await assert.rejects(
    generateText({ ...base, adapter: "anthropic", temperature: 0.2 }, mock),
    /Temperature is not supported/,
  );
  assert.equal(mock.calls.length, 1);
});

test("Gemini sends the key in a header and preserves system/image inputs", async () => {
  const mock = responder({
    responseId: "response_789",
    candidates: [
      {
        finishReason: "STOP",
        content: {
          parts: [
            { text: "hidden", thought: true },
            { text: "Gemini caption" },
          ],
        },
      },
    ],
    usageMetadata: {
      promptTokenCount: 8,
      candidatesTokenCount: 3,
      thoughtsTokenCount: 2,
    },
  });
  const result = await generateText(
    {
      ...base,
      adapter: "gemini",
      model: "models/gemini-test",
      image,
      temperature: 1.2,
    },
    mock,
  );
  assert.equal(
    mock.calls[0].url,
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-test:generateContent",
  );
  assert.equal(mock.calls[0].url.includes(key), false);
  assert.equal(mock.calls[0].headers["x-goog-api-key"], key);
  assert.equal(
    mock.calls[0].payload.systemInstruction.parts[0].text,
    "Be concise.",
  );
  assert.equal(
    mock.calls[0].payload.contents[0].parts[1].inlineData.data,
    image.base64,
  );
  assert.deepEqual(result.usage, { inputTokens: 8, outputTokens: 5 });
  assert.equal(result.text, "Gemini caption");
});

test("compatible providers require an exact operator allowlist and use Chat Completions", async () => {
  const mock = responder({
    choices: [
      { finish_reason: "stop", message: { content: "Compatible caption" } },
    ],
    usage: { prompt_tokens: 7, completion_tokens: 4 },
  });
  const input = {
    ...base,
    adapter: "openai_compatible",
    baseUrl: "https://api.groq.com/openai/v1/",
  };
  await assert.rejects(generateText(input, mock), /server allowlist/);
  assert.equal(mock.calls.length, 0);
  const result = await generateText(
    { ...input, image },
    { ...mock, allowedCompatibleHosts: ["api.groq.com"] },
  );
  assert.equal(
    mock.calls[0].url,
    "https://api.groq.com/openai/v1/chat/completions",
  );
  assert.equal(mock.calls[0].payload.messages[0].role, "system");
  assert.equal(mock.calls[0].payload.messages[1].content[1].type, "image_url");
  assert.equal(result.text, "Compatible caption");
});

test("xAI has a fixed endpoint and supports the grok adapter alias", async () => {
  const mock = responder({
    choices: [{ finish_reason: "stop", message: { content: "Grok caption" } }],
  });
  await generateText({ ...base, adapter: "grok", model: "grok-test" }, mock);
  assert.equal(mock.calls[0].url, "https://api.x.ai/v1/chat/completions");
});

test("unsafe/custom endpoints are rejected before credentials can leave the process", () => {
  for (const url of [
    "http://api.groq.com/v1",
    "https://localhost/v1",
    "https://127.0.0.1/v1",
    "https://2130706433/v1",
    "https://[::1]/v1",
    "https://api.groq.com:444/v1",
    "https://user:password@api.groq.com/v1",
    "https://api.groq.com/v1?key=x",
    "https://api.groq.com/v1#fragment",
    "https://api.groq.com.evil.example/v1",
    "https://metadata.google.internal/v1",
    "https://api.groq.com./v1",
  ])
    assert.throws(
      () =>
        validateCompatibleBaseUrl(url, [
          "api.groq.com",
          "127.0.0.1",
          "[::1]",
          "metadata.google.internal",
        ]),
      ProviderError,
    );
  assert.equal(
    validateCompatibleBaseUrl("https://api.groq.com/openai/v1/", [
      "api.groq.com",
    ]),
    "https://api.groq.com/openai/v1",
  );
});

test("invalid credentials, prompts, model IDs, temperatures and images never make a provider request", async () => {
  const mock = responder({});
  for (const input of [
    { ...base, apiKey: "key\nleak" },
    { ...base, apiKey: "short" },
    { ...base, apiKey: "non-ascii-key-🔑" },
    { ...base, prompt: "x".repeat(64_001) },
    { ...base, systemPrompt: "x".repeat(32_001) },
    { ...base, model: "../escape?api_key=secret" },
    { ...base, temperature: "1" },
    { ...base, temperature: Infinity },
    { ...base, temperature: -1 },
    { ...base, image: { ...image, mimeType: "image/jpeg" } },
    { ...base, image: { ...image, base64: "invalid" } },
    {
      ...base,
      image: {
        ...image,
        base64: Buffer.alloc(3 * 1024 * 1024 + 1).toString("base64"),
      },
    },
    { ...base, prompt: " ", systemPrompt: "" },
    { ...base, baseUrl: "https://evil.example/v1" },
  ])
    await assert.rejects(generateText(input, mock), ProviderError);
  assert.equal(mock.calls.length, 0);
});

test("HTTP errors and network errors never expose raw bodies or credentials and never retry", async () => {
  const mock = responder(
    { error: { message: `This key is invalid: ${key}` } },
    { status: 401 },
  );
  await assert.rejects(
    generateText(base, mock),
    (error) =>
      error.status === 502 &&
      error.providerStatus === 401 &&
      !error.message.includes(key),
  );
  assert.equal(mock.calls.length, 1);
  await assert.rejects(
    generateText(base, {
      fetchImpl: async () => {
        throw new Error(`Network token ${key}`);
      },
    }),
    (error) => !error.message.includes(key) && error.status === 502,
  );
  const rate = responder({}, { status: 429 });
  await assert.rejects(
    generateText(base, rate),
    (error) => error.status === 503 && error.providerStatus === 429,
  );
});

test("redirects are rejected without a follow-up request", async () => {
  const mock = responder(
    {},
    { status: 307, headers: { location: "https://evil.example/steal" } },
  );
  await assert.rejects(generateText(base, mock), /redirects are not allowed/);
  assert.equal(mock.calls.length, 1);
  assert.equal(mock.calls[0].redirect, "manual");
});

test("invalid, empty, truncated, and overlarge output is rejected", async () => {
  const responses = [
    { status: "incomplete", output: [] },
    { status: "completed", output: [] },
    {
      status: "completed",
      output: [
        {
          type: "message",
          content: [{ type: "output_text", text: "x".repeat(128_001) }],
        },
      ],
    },
  ];
  for (const value of responses)
    await assert.rejects(generateText(base, responder(value)), ProviderError);
  await assert.rejects(
    generateText(base, { fetchImpl: async () => new Response("not json") }),
    /invalid response/,
  );
  await assert.rejects(
    generateText(base, {
      fetchImpl: async () => new Response("x".repeat(1_048_577)),
    }),
    /supported size/,
  );
  await assert.rejects(
    generateText(base, {
      fetchImpl: async () =>
        new Response("{}", { headers: { "content-length": "9999999" } }),
    }),
    /supported size/,
  );
  await assert.rejects(
    generateText(
      { ...base, adapter: "gemini", model: "gemini-test" },
      responder({
        candidates: [
          {
            finishReason: "MAX_TOKENS",
            content: { parts: [{ text: "partial" }] },
          },
        ],
      }),
    ),
    /did not complete/,
  );
});

test("timeouts are sanitized and a compatible response cannot echo its credential", async () => {
  await assert.rejects(
    generateText(base, {
      fetchImpl: async () => {
        throw new DOMException(`Failed ${key}`, "AbortError");
      },
    }),
    (error) => error.status === 504 && !error.message.includes(key),
  );
  const result = await generateText(
    base,
    responder({
      id: key,
      output: [
        {
          type: "message",
          content: [{ type: "output_text", text: `Caption ${key}` }],
        },
      ],
    }),
  );
  assert.equal(result.text, "Caption [redacted]");
  assert.equal("providerRequestId" in result, false);
  await assert.rejects(
    generateText(base, {
      fetchImpl: async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(
                new DOMException("The request timed out.", "AbortError"),
              );
            },
          }),
        ),
    }),
    (error) => error.status === 504,
  );
});
