import test from "node:test";
import assert from "node:assert/strict";
import { SupabaseStore } from "../src/supabase-store.js";
import { withLock } from "../src/store.js";

const URL = "https://example.supabase.co";
const SECRET = "sb_secret_private-storage-test-key";
const USER = "11111111-1111-4111-8111-111111111111";
const JOB = "22222222-2222-4222-8222-222222222222";
const legacyKey = (role) => `header.${Buffer.from(JSON.stringify({ role })).toString("base64url")}.signature`;
const settings = (fetchImpl) => ({ url: URL, secretKey: SECRET, namespace: "project-a", fetchImpl });

test("Supabase storage persists shared state with atomic lease commands and TTLs", async () => {
  const records = new Map();
  let now = 1000;
  const fetchImpl = async (url, options) => {
    assert.equal(url.href, URL + "/rest/v1/rpc/nonchalant_state");
    assert.equal(options.method, "POST");
    assert.equal(options.redirect, "error");
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(options.headers.apikey, SECRET);
    assert.equal(options.headers.Authorization, undefined);
    assert.ok(!options.body.includes(SECRET));
    const { operation, arguments: args } = JSON.parse(options.body);
    const id = `${args.namespace}:${args.key}`;
    const old = records.get(id);
    const active = old && (old.expires === null || old.expires > now);
    let result = null;
    if (operation === "get") result = active ? old.value : null;
    else if (operation === "set") {
      result = !(args.nx && active);
      if (result) records.set(id, { value: args.value, expires: args.ttl_ms === null ? null : now + args.ttl_ms });
    } else if (operation === "compare_delete") {
      if (old && JSON.stringify(old.value) === JSON.stringify(args.value)) records.delete(id);
    } else if (operation === "compare_expire") {
      result = Boolean(active && old.expires !== null && JSON.stringify(old.value) === JSON.stringify(args.value));
      if (result) old.expires = now + args.ttl_ms;
    } else assert.fail(`Unexpected operation ${operation}`);
    return Response.json(result);
  };
  const first = new SupabaseStore(settings(fetchImpl));
  const second = new SupabaseStore(settings(fetchImpl));
  const other = new SupabaseStore({ ...settings(fetchImpl), namespace: "project-b" });
  assert.equal(await first.set("job", { status: "queued" }, { nx: true, ttlMs: 100 }), true);
  assert.deepEqual(await second.get("job"), { status: "queued" });
  assert.equal(await other.get("job"), null);
  assert.equal(await second.set("job", { status: "replaced" }, { nx: true }), false);
  now += 101;
  assert.equal(await second.get("job"), null);
  assert.equal(await second.set("job", { status: "new" }, { nx: true, ttlMs: 0 }), true);
  now += 10000;
  assert.deepEqual(await first.get("job"), { status: "new" });

  assert.equal(await first.set("lease", "owner", { nx: true, ttlMs: 100 }), true);
  assert.equal(await second.compareExpire("lease", "other-owner", 200), false);
  assert.equal(await second.compareExpire("lease", "owner", 200), true);
  now += 150;
  assert.equal(await first.get("lease"), "owner");
  await first.compareDelete("lease", "other-owner");
  assert.equal(await second.get("lease"), "owner");
  await first.compareDelete("lease", "owner");
  assert.equal(await second.get("lease"), null);

  const lock = await withLock(first, "shared", async (ownsLease) => {
    assert.equal(await ownsLease(), true);
    assert.equal((await withLock(second, "shared", async () => assert.fail("Duplicate worker"))).acquired, false);
    return "done";
  });
  assert.equal(lock.value, "done");
  assert.equal((await withLock(second, "shared", async () => "released")).value, "released");
  assert.ok(!JSON.stringify(first).includes(SECRET));
  first.close();
  second.close();
});

test("job indexes, queue operations and rate limits use the exact private RPC contract", async () => {
  const requests = [];
  let counts = 0;
  const store = new SupabaseStore(settings(async (_url, options) => {
    const command = JSON.parse(options.body);
    requests.push(command);
    const result = command.operation === "list_jobs" || command.operation === "pending"
      ? [JOB]
      : command.operation === "rate_limit" ? ++counts <= command.arguments.limit : null;
    return Response.json(result);
  }));
  await store.indexJob(USER, JOB, 1000);
  assert.deepEqual(await store.listJobs(USER), [JOB]);
  await store.enqueue(JOB, 1000);
  assert.deepEqual(await store.pending(), [JOB]);
  await store.dequeue(JOB);
  assert.equal(await store.rateLimit("generate", 1, 60000), true);
  assert.equal(await store.rateLimit("generate", 1, 60000), false);
  assert.deepEqual(requests, [
    { operation: "index_job", arguments: { namespace: "project-a", user_id: USER, job_id: JOB, created_ms: 1000 } },
    { operation: "list_jobs", arguments: { namespace: "project-a", user_id: USER, limit: 50 } },
    { operation: "enqueue", arguments: { namespace: "project-a", job_id: JOB, created_ms: 1000 } },
    { operation: "pending", arguments: { namespace: "project-a", limit: 10 } },
    { operation: "dequeue", arguments: { namespace: "project-a", job_id: JOB } },
    { operation: "rate_limit", arguments: { namespace: "project-a", key: "generate", limit: 1, window_ms: 60000 } },
    { operation: "rate_limit", arguments: { namespace: "project-a", key: "generate", limit: 1, window_ms: 60000 } },
  ]);
});

test("legacy service-role JWTs use Bearer auth while browser keys are rejected", async () => {
  const secretKey = legacyKey("service_role");
  const store = new SupabaseStore({
    ...settings(async (_url, options) => {
      assert.equal(options.headers.apikey, secretKey);
      assert.equal(options.headers.Authorization, `Bearer ${secretKey}`);
      assert.ok(!options.body.includes(secretKey));
      return Response.json(null);
    }),
    secretKey,
  });
  assert.equal(await store.get("job"), null);
  for (const key of ["", "sb_publishable_public", legacyKey("anon"), legacyKey("authenticated"), "not-a-key", SECRET + "\n"]) {
    assert.throws(() => new SupabaseStore({ ...settings(fetch), secretKey: key }), /server storage key/);
  }
});

test("invalid project origins, namespaces and arguments never send a request", async () => {
  let calls = 0;
  const options = settings(async () => { calls++; return Response.json(null); });
  for (const url of ["invalid", "http://example.supabase.co", URL + "/rest/v1", URL + "?key=private", URL + "#private", "https://user:password@example.supabase.co"]) {
    assert.throws(() => new SupabaseStore({ ...options, url }), /project origin/);
  }
  for (const namespace of ["", "has spaces", "bad/namespace", "a".repeat(254)]) {
    assert.throws(() => new SupabaseStore({ ...options, namespace }), /namespace/);
  }
  const store = new SupabaseStore(options);
  await assert.rejects(store.get(""), /storage key/);
  await assert.rejects(store.set("job", {}, { ttlMs: -1 }), /duration/);
  await assert.rejects(store.compareExpire("job", "owner", 0), /duration/);
  await assert.rejects(store.indexJob("invalid", JOB, 1), /UUID/);
  await assert.rejects(store.enqueue(JOB, Infinity), /duration/);
  await assert.rejects(store.listJobs(USER, 0), /duration/);
  await assert.rejects(store.rateLimit("generate", 1, -1), /duration/);
  assert.equal(calls, 0);
});

test("HTTP, network, redirect and parse failures are sanitized and never retried", async () => {
  for (const failure of [401, 403, 404, 429, 500, "network", "redirect", "invalid-json"]) {
    let calls = 0;
    const store = new SupabaseStore(settings(async () => {
      calls++;
      if (failure === "network" || failure === "redirect") throw new Error(SECRET);
      if (failure === "invalid-json") return new Response(SECRET);
      return Response.json({ message: SECRET }, { status: failure });
    }));
    await assert.rejects(store.get("job"), (error) => {
      assert.equal(error.status, 503);
      assert.ok(!error.message.includes(SECRET));
      return true;
    });
    assert.equal(calls, 1);
  }
});

test("unexpected RPC result shapes cannot masquerade as successful mutations", async () => {
  const store = new SupabaseStore(settings(async () => Response.json({ unexpected: true })));
  for (const operation of [
    () => store.set("job", {}),
    () => store.compareExpire("job", "owner", 10),
    () => store.compareDelete("job", "owner"),
    () => store.indexJob(USER, JOB, 1),
    () => store.listJobs(USER),
    () => store.enqueue(JOB, 1),
    () => store.dequeue(JOB),
    () => store.pending(),
    () => store.rateLimit("generate", 1, 1000),
  ]) await assert.rejects(operation(), /invalid response/);
  const badIds = new SupabaseStore(settings(async () => Response.json(["not-a-job-id"])));
  await assert.rejects(badIds.pending(), /invalid response/);
});
