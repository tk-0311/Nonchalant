import test from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createCipher } from "../src/crypto.js";

const TOKEN = "verified.supabase.user-token";
const USER = "11111111-1111-4111-8111-111111111111";

test("prompt chain catalog requires a verified superadmin and uses only that user's catalog", async () => {
  const chains = [{ id: 1, slug: "dry-humor", steps: [], issues: ["No steps configured."], captionCount: 1, inMix: false }];
  let admin = true;
  let reads = 0;
  const app = await createApp({
    ...loadConfig({}), configured: true, supabaseUrl: "https://example.supabase.co", publishableKey: "sb_publishable_test",
  }, {
    store: { close() {} }, cipher: createCipher("ab".repeat(32)),
    repository: {
      verifyUser: async (token) => { assert.equal(token, TOKEN); return { id: USER }; },
      listPromptChains: async (token) => { assert.equal(token, TOKEN); reads++; return chains; },
    },
    vault: { isAdmin: async (token, userId) => { assert.equal(token, TOKEN); assert.equal(userId, USER); return admin; } },
  });
  const request = (authorized = true) => new Request("http://localhost:4010/api/prompt-chains", {
    headers: authorized ? { Authorization: `Bearer ${TOKEN}` } : {},
  });
  assert.equal((await app.handle(request(false))).status, 401);
  assert.equal(reads, 0);
  const response = await app.handle(request());
  assert.equal(response.status, 200);
  assert.match(response.headers.get("Cache-Control"), /no-store/);
  assert.deepEqual(await response.json(), { chains });
  admin = false;
  assert.equal((await app.handle(request())).status, 403);
  assert.equal(reads, 1);
});
