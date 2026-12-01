import { waitUntil } from "@vercel/functions";
import { loadConfig } from "../src/config.js";
import { createApp } from "../src/app.js";
import type { NonchalantApp } from "../src/app.js";

let service: Promise<NonchalantApp> | undefined;
export default {
  async fetch(request: Request): Promise<Response> {
    try {
      service ||= createApp(loadConfig());
      const app = await service;
      return app.handle(request, { schedule: (promise) => waitUntil(promise) });
    } catch {
      return Response.json(
        {
          error:
            "Configure the production Supabase, admin, encryption and durable Redis settings before starting Nonchalant.",
        },
        { status: 503, headers: { "Cache-Control": "no-store" } },
      );
    }
  },
};
