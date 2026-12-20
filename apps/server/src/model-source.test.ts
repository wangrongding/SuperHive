import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { ModelSources, registerModelSources } from "./model-source.js";
import type { ModelSourceTool } from "@superhive/protocol";
let dir: string, store: ModelSources;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "model-source-"));
  store = new ModelSources(dir);
});
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});
const save = {
  action: "save",
  name: "Example",
  revision: "0",
  models: ["one", "two"],
  url: "https://example.test/v1",
  key: "fixture-only",
  noKey: false,
  responses: false,
};
it("limits access to the local owner, never returns keys and rejects stale changes", async () => {
  const app = Fastify();
  registerModelSources(app, store, (req, reply) => {
    if (req.headers.authorization === "owner") return true;
    reply.code(403).send();
    return false;
  });
  const url = "/api/local/model-source/dsh";
  const headers = { authorization: "owner" };
  try {
    expect((await app.inject({ url, method: "PUT", payload: save })).statusCode).toBe(403);
    expect((await app.inject({ url, method: "PUT", payload: save, headers })).body).not.toContain(
      save.key,
    );
    const view = await app.inject({ url, headers });
    expect(view.headers["cache-control"]).toBe("no-store");
    expect(view.body).not.toContain(save.key);
    expect(view.json().items[0].hasKey).toBe(true);
    if (process.platform !== "win32")
      expect(statSync(path.join(dir, "dsh.json")).mode & 0o777).toBe(0o600);
    expect((await app.inject({ url, method: "PUT", payload: save, headers })).statusCode).toBe(409);
  } finally {
    await app.close();
  }
});
it("never reuses credentials at a new address or on an insecure endpoint", async () => {
  await store.update("agy", save);
  const revision = store.view("agy").revision;
  const id = store.view("agy").items[0]!.id;
  for (const url of [
    "https://other.test",
    "https://example.test/v2",
    "http://example.test",
    "file:///tmp",
    "https://user:pass@example.test",
    "https://example.test/?key=test",
  ]) {
    expect(await store.update("agy", { ...save, id, url, revision, key: "" })).toEqual({
      error: "invalid",
    });
  }
  expect(await store.update("agy", { ...save, id, revision, noKey: true })).toEqual({
    error: "invalid",
  });
  expect(
    await store.update("agy", { ...save, id, revision, noKey: true, url: "http://localhost:1234" }),
  ).toMatchObject({ items: [{ hasKey: false }] });
});
it("only probes on request, without following redirects or writing the draft", async () => {
  const fetcher = vi.fn(async () =>
    Response.json({ data: [{ id: "model-A" }, { id: "invalid id" }] }),
  );
  vi.stubGlobal("fetch", fetcher);
  expect(await store.update("codex", { ...save, action: "probe", models: [] })).toMatchObject({
    available: ["model-A"],
  });
  expect(fetcher).toHaveBeenCalledWith(
    save.url + "/models",
    expect.objectContaining({ redirect: "error" }),
  );
  expect(store.view("codex")).toEqual({ enabled: false, revision: "0", items: [] });
});
it.each(["agy", "dsh", "codex", "claude", "opencode", "copilot", "gemini"] as ModelSourceTool[])(
  "isolates %s overrides and restores native launch",
  async (tool) => {
    expect(store.launch(tool)).toBeUndefined();
    await store.update(tool, save);
    const launch = new ModelSources(dir).launch(tool)!;
    expect(launch.ids).toHaveLength(2);
    expect(Object.values(launch.env)).toContain(save.key);
    expect(JSON.stringify(store.view(tool))).not.toContain(save.key);
    await store.update(tool, { revision: store.view(tool).revision, action: "disable" });
    expect(store.launch(tool)).toBeUndefined();
    const id = store.view(tool).items[0]!.id;
    await store.update(tool, { ...save, id, revision: store.view(tool).revision, key: "" });
    expect(store.launch(tool)).toEqual(launch);
    await store.update(tool, { revision: store.view(tool).revision, id, action: "remove" });
    expect(store.view(tool).items).toEqual([]);
  },
);
it("keeps DSH model namespaces, limits and credentials separate across edits and removals", async () => {
  const change = (overrides: Record<string, unknown>) =>
    store.update("dsh", { ...save, revision: store.view("dsh").revision, ...overrides });
  await change({});
  const first = store.view("dsh").items[0]!;
  expect(await change({ key: "" })).toEqual({ error: "invalid" });
  expect(await change({ name: "EXAMPLE" })).toEqual({ error: "duplicate" });
  expect(await change({ output: 8192, context: 8192 })).toEqual({ error: "limits" });
  await change({
    name: "Second",
    key: "second-fixture",
    url: "https://second.test/v1",
    context: 8192,
    output: 256,
    responses: true,
  });
  const second = store.view("dsh").items[1]!;
  expect(second.id).not.toBe(first.id);
  const { ids, env } = store.launch("dsh")!;
  expect(ids).toEqual([
    first.id + "/one",
    first.id + "/two",
    second.id + "/one",
    second.id + "/two",
  ]);
  const providers = JSON.parse(env.HIVE_DSH_PROVIDERS!);
  expect(providers[second.id].models[0]).toMatchObject({ contextWindow: 8192, maxTokens: 256 });
  expect(providers[second.id].api).toBe("openai-responses");
  expect(env[providers[second.id].apiKeyEnv]).toBe("second-fixture");
  expect(env[providers[first.id].apiKeyEnv]).toBe(save.key);
  expect(env.HIVE_DSH_PROVIDERS).not.toContain("fixture");
  expect(await change({ id: first.id, key: "", url: "https://second.test/v1" })).toEqual({
    error: "invalid",
  });
  await change({ id: first.id, key: "", models: ["new-model"] });
  expect(store.launch("dsh")!.ids[0]).toBe(first.id + "/new-model");
  await store.update("dsh", {
    revision: store.view("dsh").revision,
    action: "remove",
    id: first.id,
  });
  expect(store.view("dsh").items).toEqual([second]);
  expect(store.launch("dsh")!.env[providers[first.id].apiKeyEnv]).toBeUndefined();
});
it("does not echo provider errors or overwrite a saved profile on failed probe", async () => {
  await store.update("codex", save);
  const before = store.view("codex");
  const fetcher = vi.fn(async () => new Response("private error", { status: 401 }));
  vi.stubGlobal("fetch", fetcher);
  expect(
    await store.update("codex", {
      ...save,
      action: "probe",
      revision: before.revision,
      id: before.items[0]!.id,
      key: "",
    }),
  ).toEqual({ available: [], status: 401, reachable: false });
  expect(store.view("codex")).toEqual(before);
});
it("uses a real loopback catalog, rejects redirects and never calls inference on save", async () => {
  const fixture = Fastify();
  const hits: string[] = [];
  fixture.addHook("onRequest", async (request) => {
    hits.push(request.method + " " + request.url);
  });
  fixture.get("/v1/models", async (request) => ({
    data: [{ id: request.headers.authorization ? "unexpected" : "local-model" }],
  }));
  fixture.get("/redirect/models", async (_request, reply) => reply.redirect("/v1/models"));
  try {
    const origin = await fixture.listen({ port: 0, host: "127.0.0.1" });
    const draft = { ...save, key: "", noKey: true, url: origin + "/v1" };
    expect(await store.update("dsh", { ...draft, action: "probe" })).toEqual({
      available: ["local-model"],
      status: 200,
      reachable: true,
    });
    expect(
      await store.update("dsh", { ...draft, action: "probe", url: origin + "/redirect" }),
    ).toMatchObject({ reachable: false });
    expect(store.view("dsh").items).toEqual([]);
    expect(await store.update("dsh", draft)).toMatchObject({ enabled: true });
    expect(hits).toEqual(["GET /v1/models", "GET /redirect/models"]);
  } finally {
    await fixture.close();
  }
});
it("reads the original single-provider file without rotating its model prefix", async () => {
  const { key, name, url, models, responses } = save;
  writeFileSync(
    path.join(dir, "dsh.json"),
    JSON.stringify({
      enabled: true,
      revision: "old",
      profile: { key, name, url, models, responses },
    }),
    { mode: 0o600 },
  );
  expect(store.launch("dsh")?.ids).toEqual(["hivecustom/one", "hivecustom/two"]);
  const profile = store.view("dsh").items[0]!;
  expect(profile).toMatchObject({ context: 65536, output: 4096, hasKey: true });
  expect(
    await store.update("dsh", { ...save, id: profile.id, revision: "old", key: "" }),
  ).toMatchObject({ enabled: true });
  expect(Object.values(store.launch("dsh")!.env)).toContain(key);
});
