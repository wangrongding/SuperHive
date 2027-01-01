import type { FetchFn } from "./proxy-fetch.js";
import { POLL_MS } from "./github-actions.js";

type Page =
  { kind: "page"; data: unknown; more: boolean } | { kind: "unavailable" } | { kind: "retry" };
export type GithubReader = (url: string) => Promise<Page>;

// Actions 和回复共用同一出口的匿名额度。每页单独检查退避，禁止跟随第三方返回的链接。
export async function readGithub(
  fetch: FetchFn,
  url: string,
  signal: AbortSignal,
  now: () => number,
  backoff: (until: number) => void,
  budget: (remaining: number, reset: number) => void,
): Promise<Page> {
  try {
    const response = await fetch(url, {
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      headers: { Accept: "application/vnd.github+json", "User-Agent": "SuperHive" },
    });
    if (signal.aborted) return { kind: "retry" };
    // 匿名请求共用出口 IP 的额度，剩余 0（即使这次请求成功）也要让所有跟踪退避。
    const reset = Number(response.headers.get("x-ratelimit-reset")) * 1000;
    const remaining = response.headers.get("x-ratelimit-remaining");
    if (
      remaining &&
      Number.isFinite(reset) &&
      reset > now() &&
      Number.isFinite(Number(remaining))
    ) {
      budget(Number(remaining), reset);
    }
    const exhausted = response.headers.get("x-ratelimit-remaining") === "0";
    const wait = Number(response.headers.get("retry-after")) * 1000;
    let limited = response.status === 429 || exhausted || wait > 0;
    // 二级限流可能只在 403 的 message 里说明，不能把普通权限拒绝当成全局限流。
    if (response.status === 403 && !limited) {
      const body = await response.json().catch(() => null);
      if (signal.aborted) return { kind: "retry" };
      limited =
        typeof body?.message === "string" &&
        /\b(?:secondary rate limit|rate limit exceeded)\b/i.test(body.message);
    }
    if (limited) {
      // 有明确的恢复时刻就按它复查。再强加两分钟，可能越过这条订阅的截止时间。
      const at = now();
      const until = Math.max(
        Number.isFinite(wait) && wait > 0 ? at + wait : 0,
        exhausted && Number.isFinite(reset) ? reset : 0,
      );
      backoff(until > at ? until : at + POLL_MS);
    }
    if (!response.ok) {
      if (!response.bodyUsed) await response.body?.cancel();
      return limited || response.status >= 500 || response.status === 408
        ? { kind: "retry" }
        : { kind: "unavailable" };
    }
    return {
      kind: "page",
      data: await response.json(),
      more: /rel="next"/.test(response.headers.get("link") ?? ""),
    };
  } catch {
    // 网络/响应错误不传递给 Agent，避免带出代理、凭据或第三方响应正文。
    return { kind: "retry" };
  }
}
