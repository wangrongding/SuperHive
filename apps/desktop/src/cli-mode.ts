import { execFile } from "node:child_process";
import { appBundlePath } from "./mac-update.js";
import { DEEP_LINK_SCHEME, parseDeepLink } from "./remote-servers.js";

/** 单次经 /usr/bin/open 转交打开请求的最长等待时间；超时后释放状态并允许后续重试 */
export const CLI_REOPEN_TIMEOUT_MS = 15_000;
/** 转交深链接的最大长度，和主进程 IPC 校验口径一致 */
const MAX_DEEP_LINK_LENGTH = 4_096;
/** 等待转交的深链接队列上限，防止异常事件洪泛 */
const MAX_PENDING_DEEP_LINKS = 8;

/** CLI / Agent / Server 专用的环境变量：通过 /usr/bin/open -n 唤起桌面端时不能带过去 */
const CLI_ONLY_ENV = new Set([
  "HIVE_AGENT_TOKEN",
  "HIVE_AGENT_LAUNCH_ID",
  "HIVE_SUPERVISOR_PID",
  "HIVE_LOCAL_AGENT_CLI",
  "HIVE_CLAUDE_PROFILE",
  "HIVE_REMOTE_JOINS_DIR",
  "HIVE_REMOTE_JOIN_BACKGROUND",
  "HIVE_REMOTE_JOIN_LOG",
  "HIVE_DATABASE",
  "HIVE_SHUTDOWN_TOKEN",
  "HIVE_INSTANCE_ID",
  "HIVE_TOKEN",
  "HIVE_OWNER_PASSWORD",
  "HIVE_TRUST_LOOPBACK",
  "HIVE_HANDOVER_FILE",
  "HIVE_STATIC_DIR",
  "HIVE_HOST",
  "HIVE_PORT",
  "HIVE_PUBLIC_URL",
  "HIVE_PUBLIC_URL_MANAGED",
  "HIVE_SERVICE_MODE",
  "HIVE_NO_OPEN",
  "HIVE_DESKTOP_PACKAGED",
  "HIVE_LAUNCH_DIR",
  "HIVE_LOCAL_AGENTS",
  "HIVE_DEV_WEB_PORT",
  "HIVE_DEV_SERVER_SOURCE",
  "HIVE_DEV_SERVER_OUTPUT",
]);

/** Server 给单个受管 Agent 注入的账号档位变量：不能经 open -n 污染桌面端、内置终端和其它 Agent */
const SUPERVISED_AGENT_PROFILE_ENV = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CONFIG_DIR",
  "GEMINI_API_KEY",
  "GOOGLE_GEMINI_BASE_URL",
]);

export type CliReopenApp = {
  isPackaged: boolean;
  isReady(): boolean;
  on(event: "activate", listener: () => void): unknown;
  on(
    event: "open-url",
    listener: (event: { preventDefault(): void }, url: string) => void,
  ): unknown;
};

export type CliReopenRunOptions = {
  timeoutMs: number;
  env: NodeJS.ProcessEnv;
};

export type CliReopenRunner = (
  command: string,
  args: string[],
  options: CliReopenRunOptions,
  done: (error: Error | null) => void,
) => void;

export type ForwardCliReopenOptions = {
  run?: CliReopenRunner;
  timeoutMs?: number;
  env?: () => NodeJS.ProcessEnv;
};

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * 校验并规范化经 macOS open-url 发到后台 CLI 的深链接。
 * 只放行主进程认可的 superhive:// 链接，拒绝控制字符、超长输入和其它协议，
 * 确保传给 `/usr/bin/open --args` 的参数一定以 `superhive:` 开头，不会被当成命令行选项。
 */
export function sanitizeCliDeepLink(raw: unknown): string | undefined {
  if (typeof raw !== "string" || hasControlChar(raw)) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_DEEP_LINK_LENGTH) return undefined;
  if (!parseDeepLink(trimmed)) return undefined;
  try {
    const normalized = new URL(trimmed).href;
    if (!normalized.startsWith(`${DEEP_LINK_SCHEME}:`)) return undefined;
    return parseDeepLink(normalized) ? normalized : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `/usr/bin/open -n` 会把调用方环境变量带给新拉起的桌面端。
 * 清理掉 CLI / Agent 专用变量和受管 Agent 的账号档位变量，保留普通系统环境及
 * `SUPERHIVE_DESKTOP_*` 等桌面端隔离变量。
 */
export function cliReopenEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const stripProfile = Boolean(base.HIVE_SUPERVISOR_PID || base.HIVE_CLAUDE_PROFILE);
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue;
    if (key.startsWith("ELECTRON_")) continue;
    if (CLI_ONLY_ENV.has(key)) continue;
    if (stripProfile && SUPERVISED_AGENT_PROFILE_ENV.has(key)) continue;
    env[key] = value;
  }
  return env;
}

function formatOpenError(error: Error, deepLink?: string): string {
  const raw = error.message || String(error);
  if (!deepLink) return raw;
  return raw
    .replaceAll(deepLink, "<superhive-url>")
    .replace(/superhive:[^\s'"]+/gi, "<superhive-url>");
}

const defaultRun: CliReopenRunner = (command, args, options, done) => {
  const child = execFile(
    command,
    args,
    { timeout: options.timeoutMs, env: options.env, windowsHide: true },
    (error) => done(error),
  );
  child.unref();
};

/**
 * 打包版 CLI 和桌面端在 macOS 上共用一个 .app。桌面端退出后，系统可能把
 * 「重新打开」（activate）或 `superhive://` 深链接（open-url）交给仍在线的 Agent。
 * 这里只做安全转交，不让 CLI 自己创建窗口或抢单实例锁。
 */
export function forwardCliReopen(
  app: CliReopenApp,
  platform: NodeJS.Platform,
  exePath: string,
  options: ForwardCliReopenOptions = {},
): void {
  // 开发时的 Electron.app 不是 SuperHive 的安装包，不能单独把它打开。
  if (platform !== "darwin" || !app.isPackaged) return;
  const bundle = appBundlePath(exePath);
  if (!bundle || !bundle.startsWith("/")) return;

  const run = options.run ?? defaultRun;
  const timeoutMs = options.timeoutMs ?? CLI_REOPEN_TIMEOUT_MS;
  const readEnv = options.env ?? (() => process.env);

  let inFlight = false;
  let inFlightUrl: string | undefined;
  const pendingUrls: string[] = [];

  function launch(url?: string): void {
    inFlight = true;
    inFlightUrl = url;
    const args = url ? ["-n", bundle!, "--args", url] : ["-n", bundle!];
    let settled = false;

    const finish = (error: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      inFlight = false;
      inFlightUrl = undefined;
      if (error) {
        console.error("[superhive-desktop] failed to reopen desktop:", formatOpenError(error, url));
      }
      const nextUrl = pendingUrls.shift();
      if (nextUrl) launch(nextUrl);
    };

    const timer = setTimeout(() => {
      finish(new Error(`open timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    try {
      // 普通 open 可能再次选中这个 CLI。-n 启动无 CLI 参数的桌面入口；
      // 若桌面端已在运行，由它的单实例锁和 second-instance 负责唤起原窗口或处理深链接。
      run("/usr/bin/open", args, { timeoutMs, env: cliReopenEnv(readEnv()) }, finish);
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)));
    }
  }

  app.on("activate", () => {
    if (!app.isReady() || inFlight) return;
    launch();
  });

  app.on("open-url", (event, rawUrl) => {
    event.preventDefault();
    const safeUrl = sanitizeCliDeepLink(rawUrl);
    if (!safeUrl) return;
    if (!inFlight) {
      launch(safeUrl);
      return;
    }
    if (inFlightUrl === safeUrl || pendingUrls.includes(safeUrl)) return;
    if (pendingUrls.length < MAX_PENDING_DEEP_LINKS) pendingUrls.push(safeUrl);
  });
}

/**
 * `--superhive-cli` 模式下 Chromium 自己的数据目录（HTTP / GPU 缓存）放哪。
 * 不能和正开着的桌面端共用，也不能几个 Agent 进程共用：Windows 上缓存目录被占着时会报
 * 「Unable to move the cache: 拒绝访问」，刷满 Agent 日志。每个 Agent 按名字一个固定子目录
 * （重启复用，不越积越多），其它一次性命令（mcp list、models、--version）共用一个。
 */
export function cliUserDataName(args: readonly string[]): string {
  if (args[0] !== "join") return "oneshot";
  let name: string | undefined;
  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--name") name = args[i + 1];
    else if (arg.startsWith("--name=")) name = arg.slice("--name=".length);
  }
  const safe = (name ?? "").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64);
  return safe ? `agent-${safe}` : "oneshot";
}
