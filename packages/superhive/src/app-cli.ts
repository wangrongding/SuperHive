import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

/** 装在桌面 App 里、不放进 PATH 的 CLI：zcode（ZCode 桌面端、智谱 AutoClaw 2.x 桌面端都内置一份） */
export type AppCliProvider = "zcode";

/**
 * 用 App 自带的运行时跑 App 里的脚本：command 是 node（ZCode.app 没带单独的 node，用它的 Electron 程序当 node），
 * args 是脚本路径，env 是起进程时要叠加的变量
 */
export type AppCli = { command: string; args: string[]; app: string; env?: Record<string, string> };

export type AppCliEnv = {
  home?: string;
  platform?: NodeJS.Platform;
  pathValue?: string;
  /** 放 App 的目录；默认 /Applications 和 ~/Applications */
  applicationDirs?: string[];
  isExecutable?: (file: string) => boolean;
  isFile?: (file: string) => boolean;
};

function defaultIsFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function defaultIsExecutable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// ZCODE_APPS begin：packages/superhive 的 app-cli.ts 和 apps/server 的 agent-clis.ts 各一份，逐字一致，由 app-cli.test.ts 核对
/**
 * 内置 ZCode 的 App，按顺序找（相对 App 根目录的路径）：
 * - ZCode.app：ZCode 桌面端，登录和模型设置就是命令行读的那份（~/.zcode）。没带单独的 node，用 App 的 Electron
 *   程序加 ELECTRON_RUN_AS_NODE=1 跑（ZCode 自己也这样跑）；内置的模型配置不在 CLI 默认找的位置，用
 *   ZCODE_BUILTIN_PROVIDER_CONFIG_FILE 指过去
 * - AutoClaw2.app：智谱 AutoClaw 2.x 桌面端，自带 node，CLI 自己找得到模型配置；登录仍是 ZCode 的（~/.zcode）
 */
export const ZCODE_APPS: readonly {
  name: string;
  node: readonly string[];
  script: readonly string[];
  runAsNode?: true;
  providerConfig?: readonly string[];
}[] = [
  {
    name: "ZCode.app",
    node: ["Contents", "MacOS", "ZCode"],
    script: ["Contents", "Resources", "glm", "zcode.cjs"],
    runAsNode: true,
    providerConfig: ["Contents", "Resources", "config", "provider", "zcode-builtin.json"],
  },
  {
    name: "AutoClaw2.app",
    node: ["Contents", "Resources", "app", "vendor", "node", "bin", "node"],
    script: ["Contents", "Resources", "app", "vendor", "zcode", "zcode.cjs"],
  },
];
// ZCODE_APPS end

/**
 * 在 App 里找 CLI（只认 macOS，两个 App 都只在 Mac 上找）：先 ZCode.app、再 AutoClaw2.app，
 * 每个都找 /Applications 和 ~/Applications。要的文件缺一个就跳过这个 App
 */
export function findAppCli(_provider: AppCliProvider, env: AppCliEnv = {}): AppCli | undefined {
  if ((env.platform ?? process.platform) !== "darwin") return undefined;
  const home = env.home ?? homedir();
  const isExecutable = env.isExecutable ?? defaultIsExecutable;
  const isFile = env.isFile ?? defaultIsFile;
  const roots = env.applicationDirs ?? ["/Applications", path.join(home, "Applications")];
  for (const layout of ZCODE_APPS) {
    for (const root of roots) {
      const app = path.join(root, layout.name);
      const node = path.join(app, ...layout.node);
      const script = path.join(app, ...layout.script);
      const config = layout.providerConfig ? path.join(app, ...layout.providerConfig) : undefined;
      if (!isExecutable(node) || !isFile(script) || (config && !isFile(config))) continue;
      const vars: Record<string, string> = {
        ...(layout.runAsNode ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
        ...(config ? { ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: config } : {}),
      };
      return {
        command: node,
        args: [script],
        app,
        ...(Object.keys(vars).length > 0 ? { env: vars } : {}),
      };
    }
  }
  return undefined;
}

function onPath(name: string, pathValue: string, isExecutable: (file: string) => boolean) {
  return pathValue
    .split(path.delimiter)
    .filter((dir) => path.isAbsolute(dir))
    .some((dir) => isExecutable(path.join(dir, name)));
}

/**
 * 实际要起的命令：显式给了 --zcode（不是默认的命令名）、或 PATH 上有 zcode 时照用；
 * 否则到 App 里找，网页起的本机 Agent 不用写包装脚本。都找不到时原样返回，由启动失败给出说明
 */
export function resolveAppCli(
  provider: AppCliProvider,
  command: string,
  env: AppCliEnv = {},
): { command: string; args: string[]; app?: string; env?: Record<string, string> } {
  const isExecutable = env.isExecutable ?? defaultIsExecutable;
  if (command !== provider) return { command, args: [] };
  if (onPath(provider, env.pathValue ?? process.env.PATH ?? "", isExecutable)) {
    return { command, args: [] };
  }
  return findAppCli(provider, env) ?? { command, args: [] };
}
