import http from "node:http";
import { Readable } from "node:stream";
import { loadConfig } from "./config.js";
import { createApp } from "./app.js";

const config = loadConfig();
const app = await createApp(config);
async function* responseChunks(
  stream: ReadableStream<Uint8Array>,
): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
const server = http.createServer(async (incoming, outgoing) => {
  try {
    const origin = `http://localhost:${config.port}`;
    const method = incoming.method || "GET";
    const headers = new Headers();
    for (const [name, value] of Object.entries(incoming.headers)) {
      if (Array.isArray(value))
        value.forEach((item) => headers.append(name, item));
      else if (value !== undefined) headers.set(name, value);
    }
    const request = new Request(new URL(incoming.url || "/", origin), {
      method,
      headers,
      ...(!["GET", "HEAD"].includes(method)
        ? {
            body: Readable.toWeb(incoming) as ReadableStream<Uint8Array>,
            duplex: "half",
          }
        : {}),
    });
    const response = await app.handle(request);
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    if (response.body)
      Readable.from(responseChunks(response.body)).pipe(outgoing);
    else outgoing.end();
  } catch {
    outgoing
      .writeHead(500, { "Content-Type": "application/json" })
      .end('{"error":"The local request could not be completed."}');
  }
});
const timer = setInterval(() => {
  void app.jobs
    .recover((promise) => {
      void promise;
    })
    .catch(() => {});
}, 2000);
timer.unref();
server.listen(config.port, "127.0.0.1", () => {
  const address = server.address();
  const port =
    typeof address === "object" && address ? address.port : config.port;
  console.log(
    `Nonchalant: http://localhost:${port}\nStorage: ${config.redisUrl ? "Redis" : "local SQLite"}\nSupabase: ${config.configured ? "configured" : "configure .env.local to sign in"}`,
  );
});
let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  clearInterval(timer);
  server.close();
  await Promise.allSettled([...app.jobs.running.values()]);
  app.close();
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
