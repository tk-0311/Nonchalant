import "server-only";
import { createHash } from "node:crypto";
import { after } from "next/server";
import { createApp } from "./app";
import { loadConfig } from "./config";
import { createStore } from "./store";
import type { NonchalantApp, Schedule } from "./app";
import type { Storage } from "./store";

interface RuntimeState {
  storageKey?: string;
  store?: Promise<Storage>;
  current?: () => Promise<NonchalantApp>;
  timer?: ReturnType<typeof setInterval>;
}

const globals = globalThis as typeof globalThis & {
  nonchalantRuntime?: RuntimeState;
};
const state = (globals.nonchalantRuntime ??= {});

// Next can reload business code while the process keeps one storage handle.
let service: Promise<NonchalantApp> | undefined;
function getService(): Promise<NonchalantApp> {
  service ??= initialize().catch((error: unknown) => {
    service = undefined;
    throw error;
  });
  return service;
}
state.current = getService;

export async function startLocalRecovery(): Promise<void> {
  await getService();
}

async function initialize(): Promise<NonchalantApp> {
  const config = loadConfig();
  const storageKey = createHash("sha256")
    .update(JSON.stringify([
      config.supabaseUrl, config.dataDir, config.redisUrl, config.redisToken,
      config.vercel,
    ]))
    .digest("hex");
  if (state.store && state.storageKey !== storageKey)
    throw new Error("Restart Nonchalant after changing storage settings.");
  state.storageKey = storageKey;
  state.store ??= createStore(config).catch((error: unknown) => {
    state.store = undefined;
    throw error;
  });
  const app = await createApp(config, { store: await state.store });
  if (!config.vercel && !state.timer) {
    state.timer = setInterval(() => {
      void state.current?.()
        .then((current) => current.jobs.recover((promise) => {
          void promise.catch(() => {});
        }))
        .catch(() => {});
    }, 2000);
    state.timer.unref();
  }
  return app;
}

const schedule: Schedule = (promise) => {
  const pending = promise.catch(() => {});
  after(async () => { await pending; });
};

export async function handleRequest(request: Request): Promise<Response> {
  try {
    const app = await getService();
    const response = await app.handle(request, { schedule });
    // Durable jobs can resume on a later request as well as through /api/cron.
    after(async () => {
      const running: Promise<void>[] = [];
      await app.jobs.recover((promise) => { running.push(promise); }).catch(() => {});
      await Promise.allSettled(running);
    });
    return response;
  } catch {
    return Response.json(
      { error: "Nonchalant could not start. Check the Supabase, encryption and storage settings. Restart the server after changing storage settings." },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
}
