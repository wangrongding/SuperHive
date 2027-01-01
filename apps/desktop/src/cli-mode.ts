import { execFile } from "node:child_process";
import { appBundlePath } from "./mac-update.js";

/**
 * 打包版 CLI 和桌面端在 macOS 上共用一个 .app。桌面端退出后，访达可能把
 * 「重新打开」交给仍在线的 Agent。只转交这次打开请求，不让 CLI 自己创建窗口或抢单实例锁。
 */
export function forwardCliReopen(
  app: {
    isPackaged: boolean;
    isReady(): boolean;
    on(event: "activate", listener: () => void): void;
  },
  platform: NodeJS.Platform,
  exePath: string,
  run: (command: string, args: string[], done: (error: Error | null) => void) => void = execFile,
): void {
  // 开发时的 Electron.app 不是 SuperHive 的安装包，不能单独把它打开。
  if (platform !== "darwin" || !app.isPackaged) return;
  const bundle = appBundlePath(exePath);
  if (!bundle) return;

  let opening = false;
  app.on("activate", () => {
    if (!app.isReady() || opening) return;
    opening = true;
    // 普通 open 可能再次选中这个 CLI。-n 启动无 CLI 参数的桌面入口；
    // 若桌面端已在运行，由它的单实例锁和 second-instance 负责唤起原窗口。
    run("/usr/bin/open", ["-n", bundle], (error) => {
      opening = false;
      if (error) console.error("[superhive-desktop] failed to reopen desktop:", error.message);
    });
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
