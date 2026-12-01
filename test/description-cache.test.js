import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { SqliteStore } from "../src/store.js";
import { ImageDescriptionCache } from "../src/description-cache.js";

const USER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const IMAGE = "33333333-3333-4333-8333-333333333333";
const imageUrl = "https://images.example.test/immutable-image.png";

test("generated image descriptions are private to their owner and bound to the saved image URL", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nonchalant-cache-"));
  const store = await SqliteStore.open(directory);
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const cache = new ImageDescriptionCache(store);
  await cache.save(USER, IMAGE, "A surprised cat", { imageUrl, expectedDescription: null });
  assert.equal(await cache.get(USER, IMAGE, imageUrl), "A surprised cat");
  assert.equal(await cache.get(OTHER, IMAGE, imageUrl), null);
  assert.equal(await cache.get(USER, IMAGE, imageUrl + "?changed"), null);
  await assert.rejects(cache.save(USER, IMAGE, "A different description", { imageUrl, expectedDescription: null }), /changed during/);
  assert.equal(await cache.get(USER, IMAGE, imageUrl), "A surprised cat");
  await cache.save(USER, IMAGE, "An explicitly regenerated description", { imageUrl });
  assert.equal(await cache.get(USER, IMAGE, imageUrl), "An explicitly regenerated description");
  await cache.save(USER, IMAGE, "Description for a replaced image", { imageUrl: imageUrl + "?changed", expectedDescription: null });
  assert.equal(await cache.get(USER, IMAGE, imageUrl), null);
});
