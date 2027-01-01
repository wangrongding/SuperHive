import { githubRepositorySchema } from "@superhive/protocol";
import { z } from "zod";
import type { GithubReader } from "./github-reader.js";
import { ToolInputError } from "./tool-input-error.js";

export type ReplyTarget = {
  repository: string;
  repositoryId: number;
  number: number;
  pull: boolean;
  targetUrl: string;
};
export type Reply = {
  type: "comment" | "review" | "inline";
  id: number;
  author: string;
  url: string;
};
export type Snapshot =
  { kind: "replies"; replies: Reply[]; cost: number } | { kind: "unavailable" } | { kind: "retry" };

const login = /^[a-z\d](?:[a-z\d-]{0,98}[a-z\d])?(?:\[bot\])?$/i;
export function parseReplyUrl(url: string, author?: string) {
  const match =
    /^https:\/\/github\.com\/([a-z\d-]+\/[a-z\d._-]+)\/(issues|pull)\/([1-9]\d{0,15})\/?$/i.exec(
      url,
    );
  if (
    !match ||
    !githubRepositorySchema.safeParse(match[1]).success ||
    !Number.isSafeInteger(Number(match[3]))
  )
    throw new ToolInputError(
      "请提供公开 GitHub Issue 或 PR 链接，例如 https://github.com/owner/repo/pull/123。",
    );
  if (author !== undefined && !login.test(author))
    throw new ToolInputError("请填写 GitHub 用户名，不带 @。");
  const repository = match[1]!,
    pull = match[2]!.toLowerCase() === "pull",
    number = Number(match[3]);
  return {
    repository,
    pull,
    number,
    targetUrl: "https://github.com/" + repository + (pull ? "/pull/" : "/issues/") + number,
  };
}

const itemSchema = z.object({
  id: z.number().int().positive().safe(),
  html_url: z.string(),
  user: z.object({ login: z.string().regex(login) }).nullable(),
  submitted_at: z.string().datetime().nullish(),
  state: z.string().optional(),
});
const anchors = { comment: "issuecomment-", review: "pullrequestreview-", inline: "discussion_r" };
export const replyId = (item: Reply) => item.type + "/" + item.id;

// 三个接口的 ID 互不相关，草稿可能在更晚才提交。按首次可见的 ID 集合比较，编辑旧评论不算新回复。
// 只保留作者、类型和经核对的链接，第三方正文不会进入会话或数据库。
export async function checkReplies(read: GithubReader, target: ReplyTarget): Promise<Snapshot> {
  const base = "https://api.github.com/repositories/" + target.repositoryId;
  const paths: [Reply["type"], string][] = [["comment", "/issues/" + target.number + "/comments"]];
  if (target.pull)
    paths.push(
      ["review", "/pulls/" + target.number + "/reviews"],
      ["inline", "/pulls/" + target.number + "/comments"],
    );
  const entries = new Map<string, Reply>();
  let cost = 0;
  for (const [type, path] of paths) {
    for (let page = 1; ; page++) {
      // 有界读取，任何分页不完整时都不能用部分结果登记或通知。
      if (page > 10) return { kind: "unavailable" };
      const result = await read(base + path + "?per_page=100&page=" + page);
      cost++;
      if (result.kind !== "page") return result;
      const parsed = z.array(itemSchema).max(100).safeParse(result.data);
      if (!parsed.success) return { kind: "unavailable" };
      for (const item of parsed.data) {
        if (type === "review" && (!item.submitted_at || item.state === "PENDING")) continue;
        const url = target.targetUrl + "#" + anchors[type] + item.id;
        if (url.toLowerCase() !== item.html_url.toLowerCase()) return { kind: "unavailable" };
        const reply = { type, id: item.id, author: item.user?.login ?? "ghost", url };
        entries.set(replyId(reply), reply);
      }
      if (!result.more) break;
    }
  }
  return { kind: "replies", replies: [...entries.values()], cost };
}
