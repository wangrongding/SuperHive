import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { superhiveHome } from "./hive-server.js";
import { appBundlePath } from "./mac-update.js";
import { DEEP_LINK_SCHEME, deepLinkFromArgv, parseDeepLink } from "./remote-servers.js";

/** 单次经 /usr/bin/open 转交打开请求的最长等待时间；超时后释放状态并允许后续重试 */
export const CLI_REOPEN_TIMEOUT_MS = 15_000;
/** 一次性深链接交接文件的有效期；超时后拒绝消费并由后续清理移除 */
export const CLI_REOPEN_HANDOFF_TTL_MS = 60_000;
/** 传给新拉起桌面端的一次性交接编号参数前缀（命令行不含任何完整链接或凭据） */
export const CLI_REOPEN_HANDOFF_PREFIX = "--superhive-reopen-handoff=";
/** macOS 经访达/launchd 启动时的基础系统 PATH，由桌面端启动后自行重读登录 shell 与代理 */
export const DEFAULT_MAC_SYSTEM_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";

/** 转交深链接的最大长度，和主进程 IPC 校验口径一致 */
const MAX_DEEP_LINK_LENGTH = 4_096;
/** 等待转交的深链接队列上限，防止异常事件洪泛 */
const MAX_PENDING_DEEP_LINKS = 8;
/** 交接文件最大允许字节数，防止异常大文件 */
const MAX_HANDOFF_FILE_BYTES = 8_192;
const HANDOFF_ID_PATTERN = /^[0-9a-f]{32}$/;
const HANDOFF_FILE_PATTERN = /^([0-9a-f]{32})\.json$/;
const HANDOFF_SCRATCH_PATTERN = /^\.(?:tmp|claim)-[0-9a-f]{32}-[0-9a-f]{12}\.json$/;

/**
 * `/usr/bin/open -n` 重开桌面端时仅按白名单保留必要系统会话变量；
 * 旧代理、Provider 档位/密钥、HIVE_*、ELECTRON_*、自带 Node 与 Agent PATH 一律不回流。
 */
const REOPEN_ENV_ALLOWLIST = new Set([
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "LANG",
  "SSH_AUTH_SOCK",
  "XPC_FLAGS",
  "XPC_SERVICE_NAME",
  "__CF_USER_TEXT_ENCODING",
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
  /** 桌面主进程私有的交接目录（由桌面原本的 userData 算出，不能落在 cli/<agent> 下） */
  handoffDir?: string;
  now?: () => number;
};

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function currentUid(): number | undefined {
  return process.platform !== "win32" && typeof process.getuid === "function"
    ? process.getuid()
    : undefined;
}

/** 桌面主进程的 Electron userData 目录：指定了 SUPERHIVE_DESKTOP_DATA_DIR 时落在隔离目录里 */
export function desktopUserDataDir(
  defaultUserData: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return env.SUPERHIVE_DESKTOP_DATA_DIR
    ? path.join(superhiveHome(env), "desktop-user-data")
    : defaultUserData;
}

/** CLI 与桌面主进程共用的私有深链接一次性交接目录 */
export function cliReopenHandoffDir(desktopUserData: string): string {
  return path.join(desktopUserData, "cli-reopen-handoff");
}

/**
 * 校验并规范化经 macOS open-url 发到后台 CLI 的深链接。
 * 只放行主进程认可的 superhive:// 链接，拒绝控制字符、原始及编码后超长输入和其它协议。
 */
export function sanitizeCliDeepLink(raw: unknown): string | undefined {
  if (typeof raw !== "string" || hasControlChar(raw)) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_DEEP_LINK_LENGTH) return undefined;
  if (!parseDeepLink(trimmed)) return undefined;
  try {
    const normalized = new URL(trimmed).href;
    if (normalized.length > MAX_DEEP_LINK_LENGTH) return undefined;
    if (!normalized.startsWith(`${DEEP_LINK_SCHEME}:`)) return undefined;
    return parseDeepLink(normalized) ? normalized : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `/usr/bin/open -n` 会把调用方环境变量带给新拉起的桌面端。
 * 这里按严格白名单重构干净的桌面环境（基础系统 PATH + 必要会话变量 + 桌面隔离变量），
 * 彻底杜绝旧代理、Provider 查询档位/密钥、自带 Node 与 Agent 专用变量回流到桌面端和内置终端。
 */
export function cliReopenEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: DEFAULT_MAC_SYSTEM_PATH };
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue;
    if (
      REOPEN_ENV_ALLOWLIST.has(key) ||
      key.startsWith("LC_") ||
      (key.startsWith("SUPERHIVE_DESKTOP_") && key !== "SUPERHIVE_DESKTOP_DEV_PID")
    ) {
      env[key] = value;
    }
  }
  return env;
}

function isSecureHandoffDir(dir: string): boolean {
  try {
    const stat = lstatSync(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
    const uid = currentUid();
    if (uid !== undefined && stat.uid !== uid) return false;
    if (uid !== undefined && (stat.mode & 0o077) !== 0) {
      chmodSync(dir, 0o700);
      const after = lstatSync(dir);
      if (after.isSymbolicLink() || !after.isDirectory() || (after.mode & 0o077) !== 0) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function ensureSecureHandoffDir(dir: string): boolean {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    return false;
  }
  return isSecureHandoffDir(dir);
}

/**
 * 清理交接目录里已过期或损坏的残留文件（跳过符号链接与非本人文件）。
 * 写入中（.tmp-*）与消费中（.claim-*）的临时文件仅在超过 TTL 后清理，绝不误删正在写入的新文件。
 */
export function pruneCliReopenHandoffs(dir: string, now = Date.now()): number {
  if (!isSecureHandoffDir(dir)) return 0;
  const uid = currentUid();
  let removed = 0;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return 0;
  }
  for (const name of entries) {
    const isScratch = HANDOFF_SCRATCH_PATTERN.test(name);
    if (!isScratch && !HANDOFF_FILE_PATTERN.test(name)) continue;
    const file = path.join(dir, name);
    try {
      const stat = lstatSync(file);
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
      if (uid !== undefined && stat.uid !== uid) continue;
      if (isScratch) {
        if (now - stat.mtimeMs > CLI_REOPEN_HANDOFF_TTL_MS) {
          unlinkSync(file);
          removed += 1;
        }
        continue;
      }
      let expired = stat.size > MAX_HANDOFF_FILE_BYTES;
      if (!expired) {
        const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        try {
          const fdStat = fstatSync(fd);
          if (!fdStat.isFile() || (uid !== undefined && fdStat.uid !== uid)) continue;
          if (fdStat.size > MAX_HANDOFF_FILE_BYTES) {
            expired = true;
          } else {
            const parsed = JSON.parse(readFileSync(fd, "utf8")) as { expiresAt?: unknown };
            expired = typeof parsed.expiresAt !== "number" || now > parsed.expiresAt;
          }
        } catch {
          expired = true;
        } finally {
          closeSync(fd);
        }
      }
      if (expired) {
        unlinkSync(file);
        removed += 1;
      }
    } catch {
      /* 单条清理失败或已被并发消费不影响其余条目 */
    }
  }
  return removed;
}

/**
 * 把合法深链接以「写 0600 临时文件 → 关闭 → 原子改名」发布为一次性交接文件，
 * 返回无敏感信息的随机 32 位十六进制编号；写入或改名失败时立即清理临时文件。
 */
export function writeCliReopenHandoff(
  dir: string,
  rawUrl: string,
  now = Date.now(),
): string | undefined {
  const safeUrl = sanitizeCliDeepLink(rawUrl);
  if (!safeUrl || !ensureSecureHandoffDir(dir)) return undefined;
  pruneCliReopenHandoffs(dir, now);
  const id = randomBytes(16).toString("hex");
  const nonce = randomBytes(6).toString("hex");
  const tmpFile = path.join(dir, `.tmp-${id}-${nonce}.json`);
  const finalFile = path.join(dir, `${id}.json`);
  const payload = JSON.stringify({
    url: safeUrl,
    createdAt: now,
    expiresAt: now + CLI_REOPEN_HANDOFF_TTL_MS,
  });
  const flags =
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  let published = false;
  try {
    fd = openSync(tmpFile, flags, 0o600);
    writeFileSync(fd, payload, "utf8");
    closeSync(fd);
    fd = undefined;
    renameSync(tmpFile, finalFile);
    published = true;
    return id;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* 已关闭 */
      }
    }
    if (!published) {
      try {
        rmSync(tmpFile, { force: true });
      } catch {
        /* 已清理或未创建 */
      }
    }
  }
}

/**
 * 原子独占读取并删除一次性交接文件：读取前先原子改名为唯一 .claim-* 抢占独占权，
 * 防止并发读取者双双消费同一编号；编号非法、超时、权限异常或符号链接一律拒绝。
 */
export function consumeCliReopenHandoff(
  dir: string,
  id: string,
  now = Date.now(),
): string | undefined {
  if (!HANDOFF_ID_PATTERN.test(id) || !isSecureHandoffDir(dir)) return undefined;
  const file = path.join(dir, `${id}.json`);
  const claimFile = path.join(dir, `.claim-${id}-${randomBytes(6).toString("hex")}.json`);
  const uid = currentUid();
  try {
    const stat = lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) return undefined;
    if (uid !== undefined && stat.uid !== uid) return undefined;
  } catch {
    return undefined;
  }
  try {
    renameSync(file, claimFile);
  } catch {
    return undefined;
  }
  let fd: number | undefined;
  let ownedRegularFile = false;
  try {
    fd = openSync(claimFile, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile()) return undefined;
    if (uid !== undefined && stat.uid !== uid) return undefined;
    ownedRegularFile = true;
    if (stat.size > MAX_HANDOFF_FILE_BYTES) return undefined;
    if (uid !== undefined && (stat.mode & 0o077) !== 0) return undefined;
    const raw = readFileSync(fd, "utf8");
    const data = JSON.parse(raw) as { url?: unknown; createdAt?: unknown; expiresAt?: unknown };
    if (
      typeof data.url !== "string" ||
      typeof data.createdAt !== "number" ||
      typeof data.expiresAt !== "number"
    ) {
      return undefined;
    }
    if (now > data.expiresAt || data.createdAt > now + 5_000) return undefined;
    return sanitizeCliDeepLink(data.url);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* 已关闭 */
      }
    }
    if (ownedRegularFile) {
      try {
        rmSync(claimFile, { force: true });
      } catch {
        /* 已被消费或清理 */
      }
    } else {
      // 抢占改名已成功但 openSync / fstatSync 提前抛错：校验非符号链接常规文件后立即清理，不遗留到 TTL
      try {
        const claimStat = lstatSync(claimFile);
        if (
          !claimStat.isSymbolicLink() &&
          claimStat.isFile() &&
          (uid === undefined || claimStat.uid === uid)
        ) {
          rmSync(claimFile, { force: true });
        }
      } catch {
        /* 已不存在或不可访问 */
      }
    }
  }
}

/** open 启动直接失败时立即删掉未消费的交接文件 */
export function removeCliReopenHandoff(dir: string, id: string): void {
  if (!HANDOFF_ID_PATTERN.test(id) || !isSecureHandoffDir(dir)) return;
  const file = path.join(dir, `${id}.json`);
  const uid = currentUid();
  try {
    const stat = lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) return;
    if (uid !== undefined && stat.uid !== uid) return;
    rmSync(file, { force: true });
  } catch {
    /* 已不存在 */
  }
}

/** 从进程启动参数里提取 CLI 转交的一次性交接编号 */
export function cliReopenHandoffFromArgv(argv: readonly string[]): string | undefined {
  for (const arg of argv) {
    if (!arg.startsWith(CLI_REOPEN_HANDOFF_PREFIX)) continue;
    const id = arg.slice(CLI_REOPEN_HANDOFF_PREFIX.length);
    if (HANDOFF_ID_PATTERN.test(id)) return id;
  }
  return undefined;
}

/** 从 Electron 单实例锁的 additionalData 里提取交接编号（不受 Chromium 重排/裁剪开关影响） */
export function cliReopenHandoffFromAdditionalData(data: unknown): string | undefined {
  if (!data || typeof data !== "object") return undefined;
  const id = (data as { cliReopenHandoff?: unknown }).cliReopenHandoff;
  return typeof id === "string" && HANDOFF_ID_PATTERN.test(id) ? id : undefined;
}

/** 解析命令行里的深链接：优先消费 CLI 交接编号，其次兼容 Windows/Linux 直接传入的 superhive:// */
export function resolveArgvDeepLink(
  argv: readonly string[],
  handoffDir: string,
  now = Date.now(),
): string | undefined {
  const id = cliReopenHandoffFromArgv(argv);
  if (id) return consumeCliReopenHandoff(handoffDir, id, now);
  return deepLinkFromArgv(argv);
}

/** 解析 second-instance 传来的深链接：优先消费 additionalData / argv 里的交接编号 */
export function resolveSecondInstanceDeepLink(
  argv: readonly string[],
  additionalData: unknown,
  handoffDir: string,
  now = Date.now(),
): string | undefined {
  const id = cliReopenHandoffFromAdditionalData(additionalData) ?? cliReopenHandoffFromArgv(argv);
  if (id) return consumeCliReopenHandoff(handoffDir, id, now);
  return deepLinkFromArgv(argv);
}

/**
 * 桌面端深链接启动队列：初始化时就把冷启动参数排在队首，启动中途到达的 open-url / second-instance
 * 按真实到达顺序排在后面，避免旧的冷启动邀请反过来盖掉后点击的新邀请。
 */
export class DeepLinkQueue {
  private started = false;
  private readonly queue: string[] = [];

  constructor(
    private readonly handle: (raw: string) => void,
    initialLink?: string,
  ) {
    if (initialLink) this.queue.push(initialLink);
  }

  receive(raw: string): void {
    if (!this.started) {
      this.queue.push(raw);
      return;
    }
    this.handle(raw);
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    for (const raw of this.queue.splice(0)) this.handle(raw);
  }
}

export type LocalWebContents = {
  isDestroyed(): boolean;
  getURL(): string;
  loadURL(url: string): Promise<unknown>;
  reload(): void;
};

/**
 * 判断在 Chromium/Electron 里从 currentUrl 导航到 targetUrl 是否会退化为同文档 #hash 跳转
 * （不会触发整页重载，也不会让页面重新挂载并发送 appReady）。
 */
export function isSameDocumentNavigation(currentUrl: string, targetUrl: string): boolean {
  if (!currentUrl || !targetUrl || !targetUrl.includes("#")) return false;
  try {
    const current = new URL(currentUrl);
    const target = new URL(targetUrl);
    return (
      current.origin === target.origin &&
      current.pathname === target.pathname &&
      current.search === target.search
    );
  } catch {
    return false;
  }
}

/**
 * 判断实际页面 URL 是否已经落到目标 URL（按标准 URL 规范化后比对完整 href，含 #hash）。
 */
export function isSameTargetUrl(currentUrl: string, targetUrl: string): boolean {
  if (!currentUrl || !targetUrl) return false;
  try {
    return new URL(currentUrl).href === new URL(targetUrl).href;
  } catch {
    return currentUrl === targetUrl;
  }
}

export type NavigateLocalOptions = {
  /** 自动重试（第 2 次尝试）前回调，用于清理首轮失败残留的错误加载层或提示状态 */
  onRetry?: (reason: string) => void;
  /** 每次尝试开始/结束回调：retryAhead=true 表示本次失败后还会自动重试一次 */
  onAttemptChange?: (active: boolean, retryAhead: boolean) => void;
  /** 全部尝试失败且仍为最新请求时回调失败原因，由调用方决定进入可恢复错误态 */
  onFailure?: (reason: string) => void;
};

/**
 * 在主窗口载入本机页面 URL。
 * 日常使用（forceReload=false）直接 loadURL，保持同文档 #hash 快速切房；
 * 当加载层覆盖或服务接管/重载尚未完成（forceReload=true）且仅 #hash 变化时，
 * 先经 loadURL 切到目标 #hash，确认导航成功且实际 URL 已落到目标后再调用 reload()，
 * 确保触发真正的整页重载（!isSameDocument）让新页面重新挂载并发出 appReady。
 * 若最后一次 loadURL 被取消或尚未落到目标 URL 而仍为最新请求，绝不对旧 URL 调用 reload()，
 * 而是重试一次目标 loadURL 恢复导航；两次均失败时回调 onFailure 并返回 false，绝不误重载旧房。
 */
export async function navigateLocalPage(
  contents: LocalWebContents | undefined,
  url: string,
  forceReload: boolean,
  isCurrent: () => boolean = () => true,
  options: NavigateLocalOptions = {},
): Promise<boolean> {
  let lastReason = "navigation failed";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (!contents || contents.isDestroyed() || !isCurrent()) return false;
    if (attempt > 0) options.onRetry?.(lastReason);
    const needsReloadAfterHash = forceReload && isSameDocumentNavigation(contents.getURL(), url);
    let loaded = false;
    options.onAttemptChange?.(true, attempt === 0);
    try {
      await contents.loadURL(url);
      loaded = true;
    } catch (error) {
      loaded = false;
      lastReason = error instanceof Error && error.message ? error.message : String(error);
    } finally {
      options.onAttemptChange?.(false, false);
    }
    if (contents.isDestroyed() || !isCurrent()) return false;
    if (!loaded) continue;
    if (!needsReloadAfterHash) return true;
    if (!isSameTargetUrl(contents.getURL(), url)) {
      lastReason = "navigation did not reach target URL";
      continue;
    }
    contents.reload();
    return true;
  }
  if (contents && !contents.isDestroyed() && isCurrent()) {
    options.onFailure?.(lastReason);
  }
  return false;
}

/** 解析本机启动 hash 里附带的 `#local=<密钥>`（与网页 access-api.ts parseLocalHash 对齐） */
function parseLocalSecretHash(hash: string): { secret?: string; nextHash: string } {
  const value = hash.replace(/^#/, "");
  if (!value) return { nextHash: hash };
  const qIndex = value.indexOf("?");
  if (qIndex >= 0) {
    const room = value.slice(0, qIndex);
    const params = new URLSearchParams(value.slice(qIndex + 1));
    const secret = params.get("local")?.trim() || undefined;
    if (!secret) return { nextHash: hash };
    params.delete("local");
    const rest = params.toString();
    const prefix = room ? `#${room}` : "";
    return { secret, nextHash: rest ? `${prefix}?${rest}` : prefix };
  }
  if (value.startsWith("local=") || value.includes("&local=")) {
    const params = new URLSearchParams(value);
    const secret = params.get("local")?.trim() || undefined;
    if (!secret) return { nextHash: hash };
    params.delete("local");
    const rest = params.toString();
    return { secret, nextHash: rest ? `#${rest}` : "" };
  }
  return { nextHash: hash };
}

/**
 * 把本机启动密钥合入目标地址 hash，与网页 parseLocalHash 格式对齐：
 * - `#new2` → `#new2?local=<密钥>`
 * - `#new2?session=abc` → `#new2?session=abc&local=<密钥>`
 * - 空 hash → `#local=<密钥>`
 */
function mergeLocalSecretHash(targetHash: string, secret: string): string {
  const cleaned = parseLocalSecretHash(targetHash).nextHash.replace(/^#/, "");
  if (!cleaned) return `#local=${encodeURIComponent(secret)}`;
  const qIndex = cleaned.indexOf("?");
  if (qIndex >= 0) {
    const room = cleaned.slice(0, qIndex);
    const params = new URLSearchParams(cleaned.slice(qIndex + 1));
    params.set("local", secret);
    return `#${room}?${params.toString()}`;
  }
  if (cleaned.includes("=")) {
    const params = new URLSearchParams(cleaned);
    params.set("local", secret);
    return `#${params.toString()}`;
  }
  return `#${cleaned}?local=${encodeURIComponent(secret)}`;
}

export type LocalPagePhase = "ready" | "awaiting-load" | "awaiting-commit" | "loading";

/**
 * 协调本机首页加载与本机房间深链跳转，并按页面加载阶段与代次隔离旧页迟到信号：
 * - awaiting-load：盖上加载层 / 出错页 / 等待 Cookie 写完并发起新导航期间；
 * - awaiting-commit：主帧 !isSameDocument 导航已开始（did-start-navigation），但新文档尚未提交
 *   （did-navigate 尚未到达），此时旧文档仍存活；隔离旧页的监听登记、IPC.appReady 与 did-finish-load，
 *   避免邀请提前被旧文档消费；
 * - loading：新文档主帧已提交（did-navigate），携带递增 loadGen；
 *   仅当前代次的 IPC.appReady 或 did-finish-load 兜底计时器可将页面转为 ready；
 * - ready：当前文档已就绪，日常同文档 #hash 切房（did-navigate-in-page）无需整页重载。
 */
export class LocalPageNavigator {
  private seq = 0;
  private pendingCookie: Promise<boolean> | undefined;
  private phase: LocalPagePhase = "ready";
  private loadGen = 0;
  private retryAhead = false;
  private deferredFailure: string | undefined;
  private retryTargetUrl: string | undefined;

  markReloadRequired(): void {
    this.phase = "awaiting-load";
    this.loadGen += 1;
  }

  /**
   * 收到主帧 !isSameDocument 导航开始（did-start-navigation）：新文档尚未提交、旧文档仍存活。
   * 若仍在等待 Cookie 写入保持 awaiting-load，否则进入 awaiting-commit，继续隔离旧页监听与就绪信号。
   */
  markNavigationStarted(): void {
    this.loadGen += 1;
    this.phase = this.pendingCookie ? "awaiting-load" : "awaiting-commit";
  }

  /**
   * 收到主帧非同文档提交（did-navigate）：旧文档已被替换。
   * 若仍在等待 Cookie 写入（新导航尚未发起）仍保持 awaiting-load 并返回 undefined；
   * 否则进入 loading 阶段并返回新的页面加载代次。
   */
  markNavigationCommitted(): number | undefined {
    this.loadGen += 1;
    if (this.pendingCookie) {
      this.phase = "awaiting-load";
      return undefined;
    }
    this.phase = "loading";
    return this.loadGen;
  }

  /** 仅在新文档已提交（loading/ready）后接收页面的监听登记（promptListen/joinRequestListen/bringAgentListen） */
  canAcceptPageSignals(): boolean {
    return this.phase === "loading" || this.phase === "ready";
  }

  /** 仅在当前处于新文档 loading 阶段时返回加载代次，供 did-finish-load 挂载同代次兜底计时器 */
  loadingGeneration(): number | undefined {
    return this.phase === "loading" ? this.loadGen : undefined;
  }

  /**
   * 确认当前新文档已就绪（IPC.appReady 不传 expectedGen；did-finish-load 兜底传捕获代次）。
   * 处于 awaiting-load / awaiting-commit 或代次不匹配时返回 false，调用方应直接忽略迟到信号。
   */
  markPageReady(expectedGen?: number): boolean {
    if (this.phase === "awaiting-load" || this.phase === "awaiting-commit") return false;
    if (expectedGen !== undefined && (this.phase !== "loading" || expectedGen !== this.loadGen)) {
      return false;
    }
    this.phase = "ready";
    this.retryTargetUrl = undefined;
    this.deferredFailure = undefined;
    return true;
  }

  requiresFullReload(): boolean {
    return this.phase !== "ready";
  }

  loadPhase(): LocalPagePhase {
    return this.phase;
  }

  setAttemptState(active: boolean, retryAhead: boolean): void {
    this.retryAhead = active && retryAhead;
    if (this.retryAhead) this.deferredFailure = undefined;
  }

  /** 自动重试首轮的 did-fail-load 暂存失败原因，避免提前盖错误层或把排队提示退回系统框 */
  deferFailureIfRetrying(reason: string): boolean {
    if (!this.retryAhead) return false;
    this.deferredFailure = reason;
    return true;
  }

  takeDeferredFailure(): string | undefined {
    const reason = this.deferredFailure;
    this.deferredFailure = undefined;
    return reason;
  }

  /** 记住尚未成功落地的最新本机房间目标 URL，供出错页点「重试」时按最新目标恢复 */
  rememberTargetUrl(url: string | undefined): void {
    this.retryTargetUrl = url;
  }

  /**
   * 加载首页（含出错页重试）时若有尚未落地的最新目标房间，则沿用该目标房间：
   * - 首页无 hash（Cookie 写入正常）时直接落到目标房间的 pathname/search/hash；
   * - 首页带 `#local=<密钥>`（Cookie 写入失败的备用启动地址）时保留该密钥并合入目标房间 hash
   *   （如 `#new2?local=<密钥>`、`#new2?session=abc&local=<密钥>`），让网页 parseLocalHash
   *   清理密钥后仍精准落在目标房间；
   * - 首页本身已指定非 `#local=` 的具体房间 hash 时不覆盖。
   */
  resolveHomeUrl(homeUrl: string): string {
    if (!this.retryTargetUrl) return homeUrl;
    try {
      const home = new URL(homeUrl);
      const homeLocal = parseLocalSecretHash(home.hash);
      if (home.hash && (!homeLocal.secret || homeLocal.nextHash)) return homeUrl;
      const target = new URL(this.retryTargetUrl);
      const mergedHash = homeLocal.secret
        ? mergeLocalSecretHash(target.hash, homeLocal.secret)
        : target.hash;
      return new URL(`${target.pathname}${target.search}${mergedHash}`, home.origin).href;
    } catch {
      return homeUrl;
    }
  }

  async loadHome(
    syncCookie: () => Promise<boolean>,
    load: (cookieReady: boolean, forceReload: boolean, isCurrent: () => boolean) => void,
  ): Promise<void> {
    const mySeq = ++this.seq;
    this.markReloadRequired();
    let rawCookie: Promise<boolean>;
    try {
      rawCookie = syncCookie();
    } catch (error) {
      return Promise.reject(error);
    }
    const clearPending = () => {
      if (this.pendingCookie === cookieTask) this.pendingCookie = undefined;
    };
    const cookieTask: Promise<boolean> = rawCookie.then(
      (ready) => {
        clearPending();
        return ready;
      },
      (error) => {
        clearPending();
        throw error;
      },
    );
    this.pendingCookie = cookieTask;
    const cookieReady = await cookieTask;
    if (this.seq !== mySeq) return;
    load(cookieReady, this.requiresFullReload(), () => this.seq === mySeq);
  }

  async loadTarget(
    load: (forceReload: boolean, isCurrent: () => boolean) => void | Promise<unknown>,
  ): Promise<void> {
    const mySeq = ++this.seq;
    const waiting = this.pendingCookie;
    if (waiting) await waiting.catch(() => undefined);
    if (this.seq !== mySeq) return;
    // 若仍处于未完成的接管/重载窗口（如上一目标正在重载中），重新进入 awaiting-load 隔离上一目标的迟到就绪信号
    if (this.requiresFullReload()) this.markReloadRequired();
    await load(this.requiresFullReload(), () => this.seq === mySeq);
  }
}

/**
 * 协调主进程向页面派发 JoinRequest（菜单「加入」与 superhive://agent-join）：
 * 必须同时满足页面就绪（appReady）与监听器已挂上（joinRequestListen）才派发并清空，
 * 防止首次填写用户名等页面触发 appReady 时把尚无人接收的 Agent 邀请提前清掉。
 */
export class JoinRequestDelivery<T> {
  private pageReady = false;
  private listenerReady = false;
  private pending: T | undefined;

  constructor(private readonly deliver: (request: T) => boolean) {}

  request(item: T): void {
    if (this.pageReady && this.listenerReady && this.deliver(item)) {
      this.pending = undefined;
      return;
    }
    this.pending = item;
  }

  setPageReady(ready: boolean): void {
    this.pageReady = ready;
    this.flush();
  }

  setListenerReady(ready: boolean): void {
    this.listenerReady = ready;
    this.flush();
  }

  resetPage(): void {
    this.pageReady = false;
    this.listenerReady = false;
  }

  cancelPending(): boolean {
    if (this.pending === undefined) return false;
    this.pending = undefined;
    return true;
  }

  hasPending(): boolean {
    return this.pending !== undefined;
  }

  private flush(): void {
    if (!this.pageReady || !this.listenerReady || this.pending === undefined) return;
    const item = this.pending;
    if (this.deliver(item)) this.pending = undefined;
  }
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
 * 这里只做安全转交，不让 CLI 自己创建窗口或抢单实例锁；深链接经 0600 一次性交接文件传递，
 * 不把完整邀请链接或令牌放进进程启动参数。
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
  const bundlePath = bundle;

  const run = options.run ?? defaultRun;
  const timeoutMs = options.timeoutMs ?? CLI_REOPEN_TIMEOUT_MS;
  const readEnv = options.env ?? (() => process.env);
  const handoffDir = options.handoffDir;
  const now = options.now ?? (() => Date.now());

  let inFlight = false;
  let inFlightUrl: string | undefined;
  const pendingUrls: string[] = [];

  function drainNext(): void {
    const nextUrl = pendingUrls.shift();
    if (nextUrl) launch(nextUrl);
  }

  function launch(url?: string): void {
    let handoffId: string | undefined;
    let expiryTimer: ReturnType<typeof setTimeout> | undefined;
    if (url) {
      if (!handoffDir) {
        console.error("[superhive-desktop] failed to reopen desktop: handoff directory missing");
        drainNext();
        return;
      }
      handoffId = writeCliReopenHandoff(handoffDir, url, now());
      if (!handoffId) {
        console.error("[superhive-desktop] failed to reopen desktop: cannot write handoff file");
        drainNext();
        return;
      }
      const createdId = handoffId;
      expiryTimer = setTimeout(() => {
        removeCliReopenHandoff(handoffDir, createdId);
      }, CLI_REOPEN_HANDOFF_TTL_MS);
      expiryTimer.unref?.();
    }

    inFlight = true;
    inFlightUrl = url;
    const args = handoffId
      ? ["-n", bundlePath, "--args", `${CLI_REOPEN_HANDOFF_PREFIX}${handoffId}`]
      : ["-n", bundlePath];
    let settled = false;

    const finish = (error: Error | null, timedOut = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      inFlight = false;
      inFlightUrl = undefined;
      if (error) {
        if (handoffId && handoffDir && !timedOut) {
          clearTimeout(expiryTimer);
          removeCliReopenHandoff(handoffDir, handoffId);
        }
        console.error("[superhive-desktop] failed to reopen desktop:", formatOpenError(error, url));
      }
      drainNext();
    };

    const timer = setTimeout(() => {
      finish(new Error(`open timed out after ${timeoutMs}ms`), true);
    }, timeoutMs);
    timer.unref?.();

    try {
      // 普通 open 可能再次选中这个 CLI。-n 启动无 CLI 参数的桌面入口；
      // 若桌面端已在运行，由它的单实例锁和 second-instance 负责唤起原窗口或消费交接编号。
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
    // 仅合并相邻重复链接（A → A / A → B → B）；若中途改选了其它链接（A → B → A），必须保留最后一次选择 A
    const latestUrl = pendingUrls.at(-1) ?? inFlightUrl;
    if (latestUrl === safeUrl) return;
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
