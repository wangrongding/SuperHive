import { defaultCommandRunner, type CommandRunner } from "./command-runner.js";
import { classifyText } from "./failure.js";
import type { AgentUsage } from "./hive-protocol.js";
import {
  AgentCancelledError,
  AgentUpstreamError,
  classifiedFailure,
  type AgentAccessMode,
  type AgentReply,
  type AgentReplyInput,
  type AgentResponder,
} from "./responder.js";

/**
 * ZCode（智谱 AutoClaw 2.x 桌面端内置的 Agent CLI，`zcode -p ... --json`）的单轮结果。
 * 实测 0.17.1：{ sessionId: "sess_…", turnId, response, usage: { inputTokens, outputTokens, cacheReadTokens, … }, projection }
 */
type ZCodeResult = {
  sessionId?: string;
  response?: string;
  error?: unknown;
  usage?: {
    modelRequestCount?: number;
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  };
  projection?: { contextUsed?: number; contextWindow?: number };
};

/**
 * 访问档位对应 ZCode 的权限模式：只读用 plan（不改文件、不跑有副作用的命令），
 * 工作区用 edit，完全访问用 yolo。ZCode 的 -p 默认是 yolo，所以只读档必须显式传。
 */
export function zcodeMode(access: AgentAccessMode): string {
  switch (access) {
    case "read-only":
      return "plan";
    case "workspace":
      return "edit";
    case "full":
      return "yolo";
  }
}

/**
 * 拉起 ZCode 时叠加的环境：关掉它的模型遥测（和 Hive 拉起 dsh 时关遥测一致）。
 * ZCode 每次启动还会联网更新 Built-in（stderr 第一行 "ZCode Built-in … source=CDN"），这个没有开关，见 docs/zcode.md
 */
export const ZCODE_ENV: Readonly<Record<string, string>> = { ZCODE_MODEL_TELEMETRY_ENABLED: "0" };

/** 新会话或需要刷新规则时才把规则拼进消息，避免每轮重复堆积在会话历史里 */
function withInstructions(input: AgentReplyInput): string {
  return !input.threadId || input.refreshInstructions
    ? `${input.instructions}\n\n---\n\n${input.prompt}`
    : input.prompt;
}

function toUsage(result: ZCodeResult): AgentUsage | undefined {
  const usage = result.usage;
  if (!usage) return undefined;
  const cacheReadTokens = usage.cacheReadTokens ?? 0;
  const cacheWriteTokens = usage.cacheWriteTokens ?? 0;
  // ZCode 的 inputTokens 含缓存读写；Hive 的四个输入桶互斥，扣掉缓存部分
  const inputTokens = Math.max(0, (usage.inputTokens ?? 0) - cacheReadTokens - cacheWriteTokens);
  const contextUsed = result.projection?.contextUsed;
  const contextWindow = result.projection?.contextWindow;
  return {
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens: usage.outputTokens ?? 0,
    requests: usage.modelRequestCount ?? 1,
    peakContextTokens: contextUsed ?? 0,
    peakCacheWriteTokens: cacheWriteTokens,
    ...(contextUsed ? { lastContextTokens: contextUsed } : {}),
    ...(contextWindow ? { contextWindow } : {}),
  };
}

/** spawn 失败时 Node 给的错误码；defaultCommandRunner 会把原始错误放在 cause 里 */
function errorCode(error: unknown): string | undefined {
  for (let item = error, depth = 0; item && depth < 3; depth += 1) {
    const code = (item as { code?: unknown }).code;
    if (typeof code === "string") return code;
    item = (item as { cause?: unknown }).cause;
  }
  return undefined;
}

export class ZCodeResponder implements AgentResponder {
  private reportedHiveTools = false;

  constructor(
    private readonly options: {
      command: string;
      /** 排在 ZCode 参数前面的参数：用 App 自带的运行时跑时是 zcode.cjs 的路径 */
      commandArgs?: string[];
      /** 起进程时叠加的变量：用 ZCode.app 里那份时要 ELECTRON_RUN_AS_NODE 和内置模型配置的路径 */
      commandEnv?: Record<string, string>;
      cwd: string;
      access: AgentAccessMode;
      runner?: CommandRunner;
    },
  ) {}

  async reply(input: AgentReplyInput): Promise<AgentReply> {
    // 不注入 Hive MCP：报给成员栏标出「工具未连上」，不能悄无声息地少了工具（每个进程报一次，日志不刷屏）
    if (!this.reportedHiveTools && input.onHiveTools) {
      this.reportedHiveTools = true;
      input.onHiveTools("unavailable", "ZCode 暂不接入 Hive 工具，回复由 Bridge 代发");
    }
    const args = [
      ...(this.options.commandArgs ?? []),
      "-p",
      withInstructions(input),
      "--json",
      "--mode",
      zcodeMode(this.options.access),
      "--cwd",
      this.options.cwd,
    ];
    // plan 模式下模型会把整份方案写进 ExitPlanMode 的入参、正文只留一句开头，而 -p --json 只给正文
    // （0.17.1 实测正文只剩 288 字）。只读档不给这个工具，方案就写进正文
    if (this.options.access === "read-only") args.push("--disallowed-tools", "ExitPlanMode");
    if (input.threadId) args.push("--resume", input.threadId);

    let result;
    try {
      result = await (this.options.runner ?? defaultCommandRunner)(this.options.command, args, {
        cwd: this.options.cwd,
        env: { ...this.options.commandEnv, ...ZCODE_ENV },
        ...(input.signal ? { signal: input.signal } : {}),
      });
    } catch (error) {
      if (error instanceof AgentCancelledError) throw error;
      // 提示词走命令行参数，macOS 上整条命令行超过 ARG_MAX（约 1 MB）时起不来进程
      if (errorCode(error) === "E2BIG") {
        throw new AgentUpstreamError(
          "这一轮的上下文太长：提示词超过了系统命令行长度上限（ZCode 只能从命令行参数读提示词）",
          input.threadId,
          "context_overflow",
        );
      }
      const reason = zcodeErrorReason(error instanceof Error ? error.message : String(error));
      // 续接的会话被删掉时报 "Session not found"：归为会话失效，Bridge 会开新会话重来
      const failure = classifiedFailure(classifyText(reason), reason, input.threadId, false);
      if (failure) throw failure;
      throw new Error(`ZCode 执行失败：${reason}`, { cause: error });
    }

    const payload = parseZCodeOutput(result.stdout);
    if (!payload) {
      throw new Error(
        `ZCode 返回了无法解析的 JSON：${result.stdout.trim().slice(0, 300) || result.stderr.trim().slice(0, 300)}`,
      );
    }
    const threadId = payload.sessionId ?? input.threadId;
    if (threadId) input.onSession?.(threadId);
    const usage = toUsage(payload);
    if (usage) input.onUsage?.(usage);

    const text = payload.response?.trim();
    if (!text) {
      const detail = payload.error ? JSON.stringify(payload.error).slice(0, 240) : "";
      const message = `ZCode 没有返回可发送的文本。${detail}`;
      const failure = classifiedFailure(classifyText(message), message, input.threadId, true);
      if (failure) throw failure;
      throw new Error(message);
    }
    return { text, ...(threadId ? { threadId } : {}), ...(usage ? { usage } : {}) };
  }
}

const ZCODE_NO_MODEL =
  "ZCode 还没选模型：先登录 ZCode 并选好模型（ZCode 桌面端，或 zcode 终端界面里的 /model）";

/** stderr 里不是错误原因的行：ZCode 自己检查 Built-in 更新的日志 */
const NOISE_LINE = /^ZCode Built-in\b/;
/** 错误行："Error: …"、"XxxError: …"，以及带标签的 "APICallError [AI_APICallError]: …" */
const ERROR_LINE = /^\w*Error(?:\s+\[[^\]]*\])?:\s/;

/**
 * ZCode 出错时 stderr 先是几行日志和错误，末尾一条兜底的 "Error: Turn execution failed (traceId: …)"，
 * 后面跟着打包后的整段源码（几十 KB）。取第一条错误行（真正的原因在前面，例如 401 时是
 * "APICallError [AI_APICallError]: Unauthorized"），去掉 traceId；没有错误行时取第一条不是日志的行，
 * 免得把源码、命令行里的提示词塞进失败说明。
 */
export function zcodeErrorReason(stderr: string): string {
  // stderr 为空时 runner 给的是 execFile 的 "Command failed: <整条命令>"：命令里有多行的规则和提示词，一行都不能用
  if (stderr.trimStart().startsWith("Command failed:")) return "ZCode 异常退出，没有给出错误原因";
  const lines = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !NOISE_LINE.test(line));
  const line = lines.find((item) => ERROR_LINE.test(item)) ?? lines[0] ?? "";
  // 全新环境（~/.zcode 里没选过模型）时 ZCode 只说这一句，换成能照做的说明
  if (/Select a model before sending a message/i.test(line)) return ZCODE_NO_MODEL;
  return (
    line
      .replace(/^Error:\s*/, "")
      .replace(/\s*\(traceId:[^)]*\)\s*$/, "")
      .slice(0, 300) || "未知错误"
  );
}

/**
 * stdout 前面可能有非 JSON 的日志行（例如 "ZCode Built-in updated revision=52 source=CDN"），
 * 取第一个以 { 开头的行到结尾当作 JSON。
 */
export function parseZCodeOutput(stdout: string): ZCodeResult | undefined {
  const trimmed = stdout.trim();
  const candidates = [trimmed];
  const start = trimmed.search(/^\{/m);
  if (start > 0) candidates.push(trimmed.slice(start));
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (parsed && typeof parsed === "object") return parsed as ZCodeResult;
    } catch {
      // 换下一个候选
    }
  }
  return undefined;
}
