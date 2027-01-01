import { githubRepositorySchema } from "@superhive/protocol";
import { z } from "zod";
import type { GithubReader } from "./github-reader.js";
import { ToolInputError } from "./tool-input-error.js";

export const POLL_MS = 2 * 60_000;

type Target = { repository: string; runId: number; runAttempt?: number };

// 只从原链接提取路径参数。禁止用户信息、查询串、片段、相对路径、转义和重定向。
export function parseRunUrl(url: string): Target {
  const match =
    /^https:\/\/github\.com\/([a-z\d][a-z\d-]{0,38})\/([a-z\d._-]{1,100})\/actions\/runs\/([1-9]\d{0,15})(?:\/attempts\/([1-9]\d{0,8}))?\/?$/i.exec(
      url,
    );
  if (
    !match ||
    !githubRepositorySchema.safeParse(match[1] + "/" + match[2]).success ||
    !Number.isSafeInteger(Number(match[3]))
  ) {
    throw new ToolInputError(
      "请提供公开仓库的 GitHub Actions 运行链接 https://github.com/owner/repo/actions/runs/123（可带 /attempts/1）。",
    );
  }
  return {
    repository: match[1] + "/" + match[2],
    runId: Number(match[3]),
    ...(match[4] ? { runAttempt: Number(match[4]) } : {}),
  };
}

export const repositorySchema = z.object({
  id: z.number().int().positive().safe(),
  full_name: githubRepositorySchema,
  private: z.literal(false),
  visibility: z.literal("public").optional(),
});

const runSchema = z.object({
  id: z.number().int().positive().safe(),
  repository: repositorySchema,
  run_attempt: z.number().int().positive().safe(),
  head_sha: z.string().regex(/^[0-9a-f]{40}$/i),
  name: z.string().nullable(),
  status: z.string().regex(/^[a-z_]{1,64}$/),
  conclusion: z
    .string()
    .regex(/^[a-z_]{1,64}$/)
    .nullable(),
});

type Check =
  { kind: "run"; run: z.infer<typeof runSchema> } | { kind: "unavailable" } | { kind: "retry" };

export async function checkRun(read: GithubReader, target: Target): Promise<Check> {
  const attempt = target.runAttempt ? "/attempts/" + target.runAttempt : "";
  const url =
    "https://api.github.com/repos/" + target.repository + "/actions/runs/" + target.runId + attempt;
  const page = await read(url);
  if (page.kind !== "page") return page;
  const parsed = runSchema.safeParse(page.data);
  if (!parsed.success) return { kind: "unavailable" };
  const run = parsed.data;
  if (
    run.id !== target.runId ||
    run.repository.full_name.toLowerCase() !== target.repository.toLowerCase() ||
    (target.runAttempt && run.run_attempt !== target.runAttempt)
  )
    return { kind: "unavailable" };
  return { kind: "run", run };
}
