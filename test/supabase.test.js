import test from "node:test";
import assert from "node:assert/strict";
import { SupabaseRepository } from "../src/supabase.js";

const USER = "10000000-0000-4000-8000-000000000001";
const IMAGE = "20000000-0000-4000-8000-000000000002";
const JOB = "30000000-0000-4000-8000-000000000003";
const TASK = "40000000-0000-4000-8000-000000000004";
const model = {
  id: 4,
  name: "Caption model",
  provider_model_id: "caption-v1",
  llm_provider_id: 2,
  is_temperature_supported: true,
};
function response(body, status = 200) {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function project(fixtures = {}, { failMappingOnce = false } = {}) {
  const calls = [];
  const tables = structuredClone({
    llm_providers: [{ id: 2, name: "OpenAI" }],
    llm_models: [model],
    studies: [{ id: 7 }],
    images: [
      {
        id: IMAGE,
        url: "https://images.example.com/image.png",
        image_description: "A cat",
        additional_context: "On campus",
      },
    ],
    study_image_sets: [{ id: 8 }],
    study_image_set_image_mappings: [
      { id: 1, study_image_set_id: 8, image_id: IMAGE },
    ],
    humor_flavors: [{ id: 3, slug: "dry" }],
    humor_flavor_mix: [{ id: 1, humor_flavor_id: 3, caption_count: 2 }],
    humor_flavor_steps: [
      {
        id: 5,
        humor_flavor_id: 3,
        humor_flavor_step_type_id: 1,
        llm_input_type_id: 1,
        llm_output_type_id: 1,
        llm_model_id: 4,
        llm_system_prompt: "Write captions.",
        llm_user_prompt: "{{image_description}} {{previous}}",
        llm_temperature: 0.5,
        order_by: 1,
      },
    ],
    llm_input_types: [{ id: 1, slug: "image_and_text" }],
    llm_output_types: [{ id: 1, slug: "json" }],
    humor_flavor_step_types: [{ id: 1, slug: "generate-captions" }],
    captions: [],
    study_caption_mappings: [],
    ...fixtures,
  });
  const fetchImpl = async (url, options) => {
    url = new URL(url);
    calls.push({
      url,
      ...options,
      body: options.body ? JSON.parse(options.body) : undefined,
    });
    if (url.pathname === "/auth/v1/user")
      return response({
        id: USER,
        email: "owner@example.test",
        user_metadata: { is_admin: true },
      });
    const table = url.pathname.split("/").at(-1);
    if (!(table in tables))
      return response({ message: "secret upstream detail" }, 404);
    if (options.method === "POST") {
      if (table === "study_caption_mappings" && failMappingOnce) {
        failMappingOnce = false;
        return response({ message: "blocked" }, 403);
      }
      for (const item of JSON.parse(options.body))
        if (!item.id || !tables[table].some((row) => row.id === item.id))
          tables[table].push({
            id: item.id ?? tables[table].length + 1,
            ...item,
          });
      return response(null, 204);
    }
    let rows = tables[table].filter((row) =>
      [...url.searchParams].every(([key, value]) => {
        if (["select", "order", "offset", "limit"].includes(key)) return true;
        if (value.startsWith("eq.")) return String(row[key]) === value.slice(3);
        if (value.startsWith("in.("))
          return value.slice(4, -1).split(",").includes(String(row[key]));
        return true;
      }),
    );
    const offset = Number(url.searchParams.get("offset") || 0),
      limit = Number(url.searchParams.get("limit") || 1000);
    rows = rows.slice(offset, offset + limit);
    return response(rows);
  };
  return {
    calls,
    tables,
    repo: new SupabaseRepository({
      url: "https://project.supabase.co",
      publishableKey: "sb_publishable_test",
      fetchImpl,
    }),
  };
}

test("Supabase calls carry the public key and user bearer token and never follow redirects", async () => {
  const { repo, calls } = project();
  assert.deepEqual(await repo.verifyUser("verified-user-token"), {
    id: USER,
    email: "owner@example.test",
  });
  assert.equal(calls[0].url.pathname, "/auth/v1/user");
  assert.equal(calls[0].headers.Authorization, "Bearer verified-user-token");
  assert.equal(calls[0].headers.apikey, "sb_publishable_test");
  assert.equal(calls[0].redirect, "error");
  await assert.rejects(repo.listModels(""), /Sign in/);
});

test("privileged keys and non-origin project URLs are rejected", () => {
  const roleKey = `e30.${Buffer.from(JSON.stringify({ role: "service_role" })).toString("base64url")}.signature`;
  for (const publishableKey of [roleKey, "sb_secret_private", "missing"])
    assert.throws(
      () =>
        new SupabaseRepository({
          url: "https://project.supabase.co",
          publishableKey,
        }),
      /public Supabase/,
    );
  for (const url of [
    "http://project.supabase.co",
    "https://user:password@project.supabase.co",
    "https://project.supabase.co/rest/v1",
  ])
    assert.throws(
      () =>
        new SupabaseRepository({ url, publishableKey: "sb_publishable_test" }),
      /HTTPS Supabase/,
    );
});

test("lists are paginated and a single model lookup uses its record ID", async () => {
  const { repo, calls } = project({
    llm_models: Array.from({ length: 501 }, (_, i) => ({
      ...model,
      id: i + 1,
    })),
  });
  assert.equal((await repo.listModels("token")).length, 501);
  const reads = calls.filter((call) =>
    call.url.pathname.endsWith("/llm_models"),
  );
  assert.deepEqual(
    reads.map((call) => call.url.searchParams.get("offset")),
    ["0", "500"],
  );
  assert.equal((await repo.getModel("token", 4)).id, 4);
  assert.equal(calls.at(-1).url.searchParams.get("id"), "eq.4");
});

test("caption plans snapshot explicit flavor, model identity and raw prompts for one authorized image", async () => {
  const { repo } = project();
  const plan = await repo.planCaptionJob("token", USER, {
    studyId: 7,
    imageId: IMAGE,
    humorFlavorSlug: "dry",
  });
  assert.deepEqual(plan.imageIds, [IMAGE]);
  assert.equal(plan.tasks.length, 1);
  const task = plan.tasks[0];
  assert.equal(task.studyId, 7);
  assert.equal(task.captionCount, 2);
  assert.equal(task.flavor.slug, "dry");
  assert.equal(task.steps[0].model.provider_model_id, "caption-v1");
  assert.equal(task.steps[0].includeImage, true);
  assert.equal(task.steps[0].outputType, "json");
  assert.equal(task.steps[0].userPrompt, "{{image_description}} {{previous}}");
  assert.equal(task.steps[0].temperature, 0.5);
});

test("image-set plans deduplicate membership and use the global humor mix", async () => {
  const { repo } = project({
    study_image_set_image_mappings: [
      { id: 1, study_image_set_id: 8, image_id: IMAGE },
      { id: 2, study_image_set_id: 8, image_id: IMAGE },
    ],
  });
  const plan = await repo.planCaptionJob("token", USER, {
    studyId: 7,
    studyImageSetId: 8,
  });
  assert.deepEqual(plan.imageIds, [IMAGE]);
  assert.equal(plan.tasks.length, 1);
  assert.equal(plan.tasks[0].captionCount, 2);
});

test("caption planning enforces the same 40-task limit as job execution", async () => {
  const images = Array.from({ length: 41 }, (_, index) => ({ id: `20000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}` }));
  const { repo, calls } = project({
    images,
    study_image_set_image_mappings: images.map((image, index) => ({ id: index + 1, study_image_set_id: 8, image_id: image.id })),
  });
  await assert.rejects(repo.planCaptionJob("token", USER, { studyId: 7, studyImageSetId: 8, humorFlavorSlug: "dry" }), /at most 40/);
  assert.ok(!calls.some((call) => call.url.pathname.endsWith("humor_flavor_steps")));
});

test("plans reject inaccessible records, unsupported operations and ambiguous requests before generation", async () => {
  const { repo } = project();
  await assert.rejects(
    repo.planCaptionJob("token", USER, {
      studyId: 7,
      imageId: IMAGE,
      studyImageSetId: 8,
    }),
    /one image ID or one image set/,
  );
  await assert.rejects(
    repo.planCaptionJob("token", USER, { studyId: 9, imageId: IMAGE }),
    /study.*not found/,
  );
  await assert.rejects(
    project({
      llm_input_types: [{ id: 1, slug: "arbitrary-code" }],
    }).repo.planCaptionJob("token", USER, { studyId: 7, imageId: IMAGE }),
    /Unsupported input/,
  );
  await assert.rejects(
    project({
      llm_output_types: [{ id: 1, slug: "image" }],
    }).repo.planCaptionJob("token", USER, { studyId: 7, imageId: IMAGE }),
    /Unsupported output/,
  );
  await assert.rejects(
    project({
      humor_flavor_step_types: [{ id: 1, slug: "web-search" }],
    }).repo.planCaptionJob("token", USER, { studyId: 7, imageId: IMAGE }),
    /Unsupported step/,
  );
  await assert.rejects(
    project({ humor_flavor_mix: [] }).repo.planCaptionJob("token", USER, {
      studyId: 7,
      imageId: IMAGE,
    }),
    /Configure a humor mix/,
  );
});

test("unsupported model temperature is omitted from the execution snapshot", async () => {
  const { repo } = project({
    llm_models: [{ ...model, is_temperature_supported: false }],
  });
  const plan = await repo.planCaptionJob("token", USER, {
    studyId: 7,
    imageId: IMAGE,
  });
  assert.equal(plan.tasks[0].steps[0].temperature, null);
});

test("caption persistence uses deterministic IDs and completes partial study links on retry", async () => {
  const { repo, tables, calls } = project({}, { failMappingOnce: true });
  const task = { id: TASK, studyId: 7, imageId: IMAGE, flavor: { id: 3 } };
  await assert.rejects(
    repo.saveCaptionResults(
      "token",
      USER,
      task,
      ["One caption", "Second caption"],
      { jobId: JOB },
    ),
    /permission/,
  );
  assert.equal(tables.captions.length, 2);
  assert.equal(tables.study_caption_mappings.length, 0);
  const ids = await repo.saveCaptionResults(
    "token",
    USER,
    task,
    ["One caption", "Second caption"],
    { jobId: JOB },
  );
  assert.deepEqual(
    ids,
    tables.captions.map((caption) => caption.id),
  );
  assert.equal(tables.captions.length, 2);
  assert.equal(tables.study_caption_mappings.length, 2);
  const repeated = await repo.saveCaptionResults(
    "token",
    USER,
    task,
    ["One caption", "Second caption"],
    { jobId: JOB },
  );
  assert.deepEqual(repeated, ids);
  assert.equal(tables.study_caption_mappings.length, 2);
  const captionWrites = calls.filter(
    (call) => call.method === "POST" && call.url.pathname.endsWith("/captions"),
  );
  assert.equal(captionWrites.length, 1);
  assert.equal(captionWrites[0].body[0].is_public, false);
  assert.equal(captionWrites[0].body[0].created_by_user_id, USER);
  assert.equal(
    captionWrites[0].headers.Prefer,
    "resolution=ignore-duplicates,return=minimal",
  );
});

test("a caption edited after saving is never overwritten on task retry", async () => {
  const { repo, tables } = project();
  const task = { id: TASK, studyId: 7, imageId: IMAGE, flavor: { id: 3 } };
  await repo.saveCaptionResults("token", USER, task, ["Original"], {
    jobId: JOB,
  });
  tables.captions[0].content = "User edit";
  await assert.rejects(
    repo.saveCaptionResults("token", USER, task, ["Original"], { jobId: JOB }),
    /Existing records were not overwritten/,
  );
  assert.equal(tables.captions[0].content, "User edit");
});

test("upstream errors do not expose response bodies or masquerade as empty lists", async () => {
  const repo = new SupabaseRepository({
    url: "https://project.supabase.co",
    publishableKey: "sb_publishable_test",
    fetchImpl: async () => response({ message: "provider-key-secret" }, 403),
  });
  await assert.rejects(
    repo.listModels("token"),
    (error) =>
      error.status === 403 && !error.message.includes("provider-key-secret"),
  );
});
