import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  supportsModelSource,
  type ModelSource,
  type ModelProbe,
  type ModelSourceTool,
} from "@superhive/protocol";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";

const model = z
  .string()
  .trim()
  .regex(/^[a-zA-Z0-9_.:-][a-zA-Z0-9_.:/@+-]{0,159}$/);
const form = z.object({
  id: z
    .string()
    .regex(/^hivecustom(?:[a-f0-9]{12})?$/)
    .or(z.literal(""))
    .default(""),
  context: z.number().int().min(2).max(10000000).default(65536),
  output: z.number().int().min(1).max(9999999).default(4096),
  name: z
    .string()
    .trim()
    .min(1)
    .max(60)
    .regex(/^[^{}\p{Cc}]+$/u),
  url: z
    .string()
    .trim()
    .max(512)
    .url()
    .refine((s) => !/[?#{}\\\s"<>]/.test(s)),
  models: z.array(model).max(48),
  key: z
    .string()
    .max(4096)
    .regex(/^[!-~]*$/),
  responses: z.boolean(),
});
const stored = z.object({
  revision: z.string(),
  enabled: z.boolean(),
  items: z.array(form).max(32),
});
type Stored = z.infer<typeof stored>;
type Profile = z.infer<typeof form>;
const edit = z.union([
  z.object({ revision: z.string(), action: z.enum(["disable", "enable"]) }).strict(),
  z.object({ revision: z.string(), action: z.literal("remove"), id: z.string().min(1) }).strict(),
  form
    .extend({ revision: z.string(), action: z.enum(["save", "probe"]), noKey: z.boolean() })
    .strict(),
]);
function publicView({ revision, enabled, items }: Stored): ModelSource {
  return {
    revision,
    enabled,
    items: items.map(({ key, ...profile }) => ({ ...profile, hasKey: !!key })),
  };
}
function base(tool: ModelSourceTool, url: string) {
  return tool === "agy" || tool === "claude" ? url.replace(/\/v1$/i, "") : url;
}
function fresh(
  tool: ModelSourceTool,
  input: z.infer<typeof edit>,
  old: Stored,
): Stored | { error: string } | { probe: Profile } {
  const revision = randomUUID();
  const invalid = { error: "invalid" };
  if (input.action === "remove") {
    const items = old.items.filter((p) => p.id !== input.id);
    if (items.length === old.items.length) return invalid;
    return { revision, items, enabled: old.enabled && !!items.length };
  }
  if (!("url" in input)) {
    if (!old.items.length) return invalid;
    return { ...old, revision, enabled: input.action === "enable" };
  }
  if (input.responses && tool !== "dsh") return invalid;
  if (input.context <= input.output) return { error: "limits" };
  const previous = old.items.find((p) => p.id === input.id);
  if (input.id && !previous) return invalid;
  const u = new URL(input.url);
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
  if (
    u.username ||
    u.password ||
    !(u.protocol === "https:" || (local && u.protocol === "http:")) ||
    (input.noKey && !local)
  )
    return invalid;
  const url = u.href.replace(/\/+$/, "");
  const key = input.noKey ? "" : input.key || (previous?.url === url ? previous.key : "");
  if (!key && !input.noKey) return invalid;
  const models = [...new Set(input.models)];
  const id = previous?.id ?? "hivecustom" + randomUUID().slice(-12);
  const profile = {
    id,
    name: input.name,
    url,
    models,
    key,
    responses: input.responses,
    context: input.context,
    output: input.output,
  };
  if (input.action === "probe") return { probe: profile };
  if (!models.length) return invalid;
  if (!previous && old.items.length >= (tool === "dsh" ? 32 : 1)) return { error: "limit" };
  if (old.items.some((p) => p.id !== id && p.name.toLowerCase() === input.name.toLowerCase()))
    return { error: "duplicate" };
  const items = previous
    ? old.items.map((p) => (p.id === id ? profile : p))
    : [...old.items, profile];
  return { revision, enabled: true, items };
}

/** Keys are only sent to the selected origin. This never runs a completion. */
async function probe(tool: ModelSourceTool, p: Profile): Promise<ModelProbe> {
  const url =
    base(tool, p.url) +
    (tool === "gemini" ? "/v1beta" : tool === "claude" || tool === "agy" ? "/v1" : "");
  const headers = new Headers();
  if (tool === "claude") {
    headers.set("anthropic-version", "2023-06-01");
    if (p.key) headers.set("x-api-key", p.key);
  } else if (tool === "gemini") {
    if (p.key) headers.set("x-goog-api-key", p.key);
  } else if (p.key) headers.set("authorization", "Bearer " + p.key);
  let status = 0;
  try {
    const response = await fetch(url + "/models", {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(6000),
    });
    status = response.status;
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      return { status, available: [], reachable: false };
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 2 * 1024 * 1024) {
        await reader.cancel();
        break;
      }
      chunks.push(value);
    }
    const list = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const rows: unknown[] = list.data ?? list.models;
    if (Array.isArray(rows) && size <= 2 * 1024 * 1024) {
      const available = rows.slice(0, 500).flatMap((row) => {
        const item = row as { id?: unknown; name?: unknown };
        const id = model.safeParse(
          item?.id ?? (typeof item?.name === "string" ? item.name.replace(/^models\//, "") : ""),
        );
        return id.success && id.data !== p.key ? [id.data] : [];
      });
      return { status, available, reachable: true };
    }
  } catch {
    /* Do not return the endpoint, response body or credential in diagnostics. */
  }
  return { status, available: [], reachable: false };
}

export class ModelSources {
  constructor(private readonly dir: string) {}
  private file(tool: ModelSourceTool) {
    return path.join(this.dir, tool + ".json");
  }
  private read(tool: ModelSourceTool): Stored {
    try {
      const data = JSON.parse(readFileSync(this.file(tool), "utf8"));
      // Preserve a previously saved single provider and its model prefix.
      if (!("items" in data))
        data.items = data.profile ? [{ ...data.profile, id: "hivecustom" }] : [];
      return stored.parse(data);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT")
        return { revision: "0", enabled: false, items: [] };
      throw new Error("Unreadable model source");
    }
  }
  view(tool: ModelSourceTool) {
    return publicView(this.read(tool));
  }
  async update(tool: ModelSourceTool, body: unknown) {
    const input = edit.safeParse(body);
    if (!input.success) return { error: "invalid" } as const;
    const old = this.read(tool);
    if (input.data.revision !== old.revision) return { error: "stale" } as const;
    const next = fresh(tool, input.data, old);
    if ("error" in next) return next;
    if ("probe" in next) return probe(tool, next.probe);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = path.join(this.dir, next.revision + ".tmp");
    try {
      writeFileSync(tmp, JSON.stringify(next), { mode: 0o600, flag: "wx" });
      renameSync(tmp, this.file(tool));
    } finally {
      rmSync(tmp, { force: true });
    }
    return publicView(next);
  }
  launch(tool: string) {
    if (!supportsModelSource(tool)) return;
    const { enabled, items } = this.read(tool);
    const [p] = items;
    if (!enabled || !p) return;
    const url = base(tool, p.url),
      key = p.key || "local-no-key";
    const ids =
      tool === "dsh"
        ? items.flatMap((item) => item.models.map((id) => item.id + "/" + id))
        : p.models.map((m) => (tool === "opencode" ? "hivecustom/" + m : m));
    const env: Record<string, string> = { HIVE_CUSTOM_MODELS: JSON.stringify(ids) };
    switch (tool) {
      case "agy":
        Object.assign(env, {
          AGY_LLM_GATEWAY_URL: url,
          AGY_LLM_GATEWAY_API_KEY: key,
          AGY_LLM_GATEWAY_MODELS: ids.join(","),
          AGY_LLM_GATEWAY_WIRE_PROTOCOL: "openai",
        });
        break;
      case "claude":
        Object.assign(env, {
          ANTHROPIC_BASE_URL: url,
          ANTHROPIC_API_KEY: key,
          ANTHROPIC_AUTH_TOKEN: "",
          CLAUDE_CODE_OAUTH_TOKEN: "",
          ANTHROPIC_MODEL: ids[0],
          ANTHROPIC_DEFAULT_HAIKU_MODEL: ids[0],
          ANTHROPIC_DEFAULT_SONNET_MODEL: ids[0],
          ANTHROPIC_DEFAULT_OPUS_MODEL: ids[0],
        });
        break;
      case "gemini":
        Object.assign(env, {
          GOOGLE_GEMINI_BASE_URL: url,
          GEMINI_API_KEY: key,
          GEMINI_DEFAULT_AUTH_TYPE: "gemini-api-key",
          GOOGLE_GENAI_USE_VERTEXAI: "false",
          GEMINI_MODEL: ids[0],
        });
        break;
      case "copilot":
        Object.assign(env, {
          COPILOT_PROVIDER_TYPE: "openai",
          COPILOT_PROVIDER_BASE_URL: url,
          COPILOT_PROVIDER_API_KEY: key,
          COPILOT_PROVIDER_BEARER_TOKEN: "",
        });
        break;
      case "codex":
        Object.assign(env, { HIVE_CODEX_BASE: url, HIVE_CODEX_KEY: key });
        break;
      case "opencode":
        Object.assign(env, {
          HIVE_OPENCODE_KEY: key,
          OPENCODE_CONFIG_CONTENT: JSON.stringify({
            model: ids[0],
            provider: {
              hivecustom: {
                npm: "@ai-sdk/openai-compatible",
                name: p.name,
                options: { baseURL: url, apiKey: "{env:HIVE_OPENCODE_KEY}" },
                models: Object.fromEntries(p.models.map((id) => [id, { name: id }])),
              },
            },
          }),
        });
        break;
      case "dsh":
        env.HIVE_DSH_PROVIDERS = JSON.stringify(
          Object.fromEntries(
            items.map((item) => {
              const apiKeyEnv = "HIVE_DSH_KEY_" + item.id.toUpperCase();
              env[apiKeyEnv] = item.key || "local-no-key";
              return [
                item.id,
                {
                  api: item.responses ? "openai-responses" : "openai-completions",
                  baseURL: item.url,
                  displayName: item.name,
                  apiKeyEnv,
                  models: item.models.map((id) => ({
                    id,
                    name: item.name + " · " + id,
                    input: ["text"],
                    contextWindow: item.context,
                    maxTokens: item.output,
                  })),
                },
              ];
            }),
          ),
        );
    }
    return { ids, env };
  }
}

export function registerModelSources(
  app: FastifyInstance,
  store: ModelSources,
  authorize: (req: FastifyRequest, reply: FastifyReply) => boolean,
) {
  for (const method of ["GET", "PUT"] as const)
    app.route<{ Params: { tool: string } }>({
      method,
      url: "/api/local/model-source/:tool",
      bodyLimit: 32768,
      async handler(req, reply) {
        reply.header("Cache-Control", "no-store");
        if (!authorize(req, reply)) return reply;
        const { tool } = req.params;
        if (!supportsModelSource(tool)) return reply.code(404).send({ error: "unsupported" });
        try {
          if (method === "GET") return store.view(tool);
          const result = await store.update(tool, req.body);
          if ("error" in result)
            return reply.code(result.error === "stale" ? 409 : 400).send(result);
          return result;
        } catch {
          return reply.code(500).send({ error: "storage" });
        }
      },
    });
}
