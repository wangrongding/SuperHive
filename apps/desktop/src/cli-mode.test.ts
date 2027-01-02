import { EventEmitter } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { build as esbuild } from "esbuild";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JoinRequest, PagePrompt } from "./ipc-contract.js";
import { localBrowserUrl } from "./local-hive.js";
import { PagePrompts } from "./page-prompts.js";
import { parseDeepLink } from "./remote-servers.js";
import { SplashController } from "./splash.js";
import {
  CLI_REOPEN_HANDOFF_PREFIX,
  CLI_REOPEN_HANDOFF_TTL_MS,
  CLI_REOPEN_TIMEOUT_MS,
  cliReopenEnv,
  cliReopenHandoffDir,
  cliReopenHandoffFromAdditionalData,
  cliReopenHandoffFromArgv,
  cliUserDataName,
  consumeCliReopenHandoff,
  DeepLinkQueue,
  DEFAULT_MAC_SYSTEM_PATH,
  desktopUserDataDir,
  forwardCliReopen,
  isSameDocumentNavigation,
  isSameTargetUrl,
  JoinRequestDelivery,
  LocalPageNavigator,
  navigateLocalPage,
  pruneCliReopenHandoffs,
  resolveArgvDeepLink,
  resolveSecondInstanceDeepLink,
  sanitizeCliDeepLink,
  writeCliReopenHandoff,
  type CliReopenRunner,
} from "./cli-mode.js";

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "superhive-cli-mode-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("cliUserDataName", () => {
  it("gives each joined agent its own directory and shares one for one-shot commands", () => {
    expect(cliUserDataName(["join", "--server=http://x", "--name=ddd-claude"])).toBe(
      "agent-ddd-claude",
    );
    expect(cliUserDataName(["join", "--name", "rd codex/2"])).toBe("agent-rd_codex_2");
    expect(cliUserDataName(["join"])).toBe("oneshot");
    expect(cliUserDataName(["mcp", "list", "--name=x"])).toBe("oneshot");
    expect(cliUserDataName(["--version"])).toBe("oneshot");
  });
});

describe("desktopUserDataDir", () => {
  it("常规模式保留 Electron 默认目录，隔离模式与 runApp 对齐到同一 desktop-user-data", () => {
    expect(desktopUserDataDir("/Users/me/Library/Application Support/SuperHive", {})).toBe(
      "/Users/me/Library/Application Support/SuperHive",
    );
    const iso = "/tmp/isolated-superhive";
    expect(
      desktopUserDataDir("/Users/me/Library/Application Support/SuperHive", {
        SUPERHIVE_DESKTOP_DATA_DIR: iso,
      }),
    ).toBe(path.join(path.resolve(iso), "desktop-user-data"));
  });
});

describe("sanitizeCliDeepLink", () => {
  const validJoin =
    "superhive://join?url=http%3A%2F%2F10.0.0.2%3A8787%2F%23kx001%3Finvite%3Dhvi_abc";
  const validAgentJoin =
    "superhive://agent-join?server=http%3A%2F%2F10.0.0.2%3A8787&room=kx001&name=caibao-claude&token=hvs_abcdefgh123";

  it("放行合法的 superhive:// 深链接并规范化协议头", () => {
    expect(sanitizeCliDeepLink(validJoin)).toBe(validJoin);
    expect(sanitizeCliDeepLink(`  ${validJoin.replace("superhive:", "SUPERHIVE:")}  `)).toBe(
      validJoin,
    );
    expect(sanitizeCliDeepLink("superhive:join?url=http%3A%2F%2F10.0.0.2%3A8787%2F")).toBe(
      "superhive:join?url=http%3A%2F%2F10.0.0.2%3A8787%2F",
    );
    expect(sanitizeCliDeepLink(validAgentJoin)).toBe(validAgentJoin);
  });

  it("拒绝非法协议、可疑参数、选项注入、控制字符以及原始或规范化后超长链接", () => {
    // 560 个非 ASCII 字符经 URL 百分号编码后会膨胀到 5000+ 字符，规范化后必须拦截
    const expandedTooLong = `superhive://join?url=http%3A%2F%2F10.0.0.2%3A8787%2F%23r1&note=${"测".repeat(560)}`;
    expect(expandedTooLong.length).toBeLessThan(1000);
    expect(new URL(expandedTooLong).href.length).toBeGreaterThan(4096);

    for (const bad of [
      "",
      "   ",
      "--superhive-cli",
      "-n",
      "file:///etc/passwd",
      "https://example.com",
      "javascript:alert(1)",
      "superhive://format-disk",
      "superhive://join?url=file%3A%2F%2F%2Fetc%2Fpasswd",
      "superhive://agent-join?server=http%3A%2F%2Fa&room=..%2F&name=x&token=hvs_12345678",
      `${validJoin}\0--evil`,
      `${validJoin}\n--evil`,
      `${validJoin}\r`,
      `\t${validJoin}`,
      `superhive://join?url=${encodeURIComponent(`http://10.0.0.2:8787/#${"a".repeat(4100)}`)}`,
      expandedTooLong,
      null,
      undefined,
      123,
    ]) {
      expect(sanitizeCliDeepLink(bad)).toBeUndefined();
    }
  });
});

describe("cliReopenEnv", () => {
  it("严格白名单重构桌面环境：彻底拦截旧代理、无受管标记的 Google/Provider 档位、自带 Node 与 Agent PATH", () => {
    const input: NodeJS.ProcessEnv = {
      HOME: "/Users/test",
      USER: "test",
      LOGNAME: "test",
      SHELL: "/bin/zsh",
      TMPDIR: "/var/folders/tmp",
      LANG: "zh_CN.UTF-8",
      LC_ALL: "zh_CN.UTF-8",
      SSH_AUTH_SOCK: "/tmp/ssh.sock",
      XPC_FLAGS: "0x0",
      XPC_SERVICE_NAME: "0",
      __CF_USER_TEXT_ENCODING: "0x1F5:0x19:0x34",
      SUPERHIVE_DESKTOP_DATA_DIR: "/tmp/isolated-hive",
      SUPERHIVE_DESKTOP_PORT: "18787",
      SUPERHIVE_DESKTOP_UPDATE_CHECK: "0",
      SUPERHIVE_DESKTOP_DEV_PID: "777",
      // 全部应当被白名单挡住的派生/敏感/旧配置变量（不含 HIVE_SUPERVISOR_PID 也要挡住）
      PATH: "/Users/test/.superhive/agent-clis/bin:/Applications/SuperHive.app/Contents/Resources/node/bin:/usr/bin:/bin",
      HTTP_PROXY: "http://127.0.0.1:7890",
      HTTPS_PROXY: "http://127.0.0.1:7890",
      ALL_PROXY: "socks5://127.0.0.1:7891",
      NO_PROXY: "localhost",
      http_proxy: "http://127.0.0.1:7890",
      https_proxy: "http://127.0.0.1:7890",
      all_proxy: "socks5://127.0.0.1:7891",
      no_proxy: "localhost",
      SUPERHIVE_BUNDLED_NODE: "/Applications/SuperHive.app/Contents/Resources/node/bin/node",
      SUPERHIVE_AGENT_CLIS_DIR: "/Users/test/Library/Application Support/SuperHive/agent-clis",
      ELECTRON_RUN_AS_NODE: "1",
      HIVE_AGENT_TOKEN: "secret-agent-token",
      HIVE_AGENT_LAUNCH_ID: "launch-1",
      HIVE_LOCAL_AGENT_CLI:
        '["/Applications/SuperHive.app/Contents/MacOS/SuperHive","--superhive-cli"]',
      HIVE_REMOTE_JOINS_DIR: "/tmp/remote-joins",
      HIVE_SHUTDOWN_TOKEN: "secret-shutdown",
      HIVE_DATABASE: "/tmp/hive.sqlite",
      GEMINI_API_KEY: "gem-query-key",
      GOOGLE_GEMINI_BASE_URL: "https://gem.example.com",
      ANTHROPIC_API_KEY: "sk-ant-profile",
      ANTHROPIC_AUTH_TOKEN: "tok-ant-profile",
      ANTHROPIC_BASE_URL: "https://proxy.example.com",
      CLAUDE_CONFIG_DIR: "/tmp/claude-profile",
      OPENAI_API_KEY: "sk-openai",
      CODEX_HOME: "/tmp/codex-home",
    };

    const cleaned = cliReopenEnv(input);
    expect(cleaned).toEqual({
      PATH: DEFAULT_MAC_SYSTEM_PATH,
      HOME: "/Users/test",
      USER: "test",
      LOGNAME: "test",
      SHELL: "/bin/zsh",
      TMPDIR: "/var/folders/tmp",
      LANG: "zh_CN.UTF-8",
      LC_ALL: "zh_CN.UTF-8",
      SSH_AUTH_SOCK: "/tmp/ssh.sock",
      XPC_FLAGS: "0x0",
      XPC_SERVICE_NAME: "0",
      __CF_USER_TEXT_ENCODING: "0x1F5:0x19:0x34",
      SUPERHIVE_DESKTOP_DATA_DIR: "/tmp/isolated-hive",
      SUPERHIVE_DESKTOP_PORT: "18787",
      SUPERHIVE_DESKTOP_UPDATE_CHECK: "0",
    });
    // 不修改原始环境对象
    expect(input.HTTP_PROXY).toBe("http://127.0.0.1:7890");
    expect(input.GEMINI_API_KEY).toBe("gem-query-key");
  });
});

describe("cli reopen handoff files", () => {
  const joinUrl = "superhive://join?url=http%3A%2F%2F10.0.0.2%3A8787%2F%23kx001%3Finvite%3Dhvi_abc";
  const agentJoinUrl =
    "superhive://agent-join?server=http%3A%2F%2F10.0.0.2%3A8787&room=kx001&name=caibao-claude&token=hvs_secret_token_999";

  it("写入 0700 目录与 0600 一次性交接文件，消费后立即删除且不可二次读取", () => {
    const dir = cliReopenHandoffDir(tempDir());
    const t0 = 1_700_000_000_000;
    const id = writeCliReopenHandoff(dir, agentJoinUrl, t0);
    expect(id).toMatch(/^[0-9a-f]{32}$/);

    const file = path.join(dir, `${id}.json`);
    expect(existsSync(file)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }

    expect(consumeCliReopenHandoff(dir, id!, t0 + 1_000)).toBe(agentJoinUrl);
    expect(existsSync(file)).toBe(false);
    // 二次消费必然失败
    expect(consumeCliReopenHandoff(dir, id!, t0 + 1_000)).toBeUndefined();
  });

  it("拒绝过期、路径穿越、损坏、权限放宽及符号链接交接文件，并支持清理过期残留", () => {
    const root = tempDir();
    const dir = cliReopenHandoffDir(root);
    const t0 = 1_700_000_000_000;

    // 过期文件被拒绝消费并清理
    const expiredId = writeCliReopenHandoff(dir, joinUrl, t0)!;
    expect(
      consumeCliReopenHandoff(dir, expiredId, t0 + CLI_REOPEN_HANDOFF_TTL_MS + 1),
    ).toBeUndefined();
    expect(existsSync(path.join(dir, `${expiredId}.json`))).toBe(false);

    // 批量清理过期与损坏文件，保留有效文件
    const staleId = writeCliReopenHandoff(dir, joinUrl, t0)!;
    const freshId = writeCliReopenHandoff(dir, agentJoinUrl, t0 + 50_000)!;
    const corruptId = "a".repeat(32);
    writeFileSync(path.join(dir, `${corruptId}.json`), "{not-json", { mode: 0o600 });
    expect(pruneCliReopenHandoffs(dir, t0 + CLI_REOPEN_HANDOFF_TTL_MS + 1)).toBe(2);
    expect(existsSync(path.join(dir, `${staleId}.json`))).toBe(false);
    expect(existsSync(path.join(dir, `${corruptId}.json`))).toBe(false);
    expect(existsSync(path.join(dir, `${freshId}.json`))).toBe(true);

    // 路径穿越与非法编号拒绝
    expect(consumeCliReopenHandoff(dir, "../escape")).toBeUndefined();
    expect(consumeCliReopenHandoff(dir, "not-hex")).toBeUndefined();

    if (process.platform !== "win32") {
      // 权限过宽（0644）的篡改文件被拒绝
      const looseId = "b".repeat(32);
      const looseFile = path.join(dir, `${looseId}.json`);
      writeFileSync(
        looseFile,
        JSON.stringify({ url: joinUrl, createdAt: t0, expiresAt: t0 + 60_000 }),
        { mode: 0o644 },
      );
      chmodSync(looseFile, 0o644);
      expect(consumeCliReopenHandoff(dir, looseId, t0 + 1_000)).toBeUndefined();

      // 符号链接文件被 O_NOFOLLOW 拒绝，且不删除指向的真实文件
      const secretTarget = path.join(root, "real-target.json");
      writeFileSync(
        secretTarget,
        JSON.stringify({ url: joinUrl, createdAt: t0, expiresAt: t0 + 60_000 }),
        { mode: 0o600 },
      );
      const symId = "c".repeat(32);
      symlinkSync(secretTarget, path.join(dir, `${symId}.json`));
      expect(consumeCliReopenHandoff(dir, symId, t0 + 1_000)).toBeUndefined();
      expect(existsSync(secretTarget)).toBe(true);

      // 符号链接目录拒绝读写
      const realDir = path.join(root, "real-dir");
      mkdirSync(realDir, { mode: 0o700 });
      const symDir = path.join(root, "sym-handoff");
      symlinkSync(realDir, symDir);
      expect(writeCliReopenHandoff(symDir, joinUrl, t0)).toBeUndefined();
      expect(consumeCliReopenHandoff(symDir, freshId, t0 + 51_000)).toBeUndefined();
    }
  });

  it("解析 argv 与 second-instance additionalData 交接编号，并兼容直接传入的 superhive://", () => {
    const dir = cliReopenHandoffDir(tempDir());
    const t0 = 1_700_000_000_000;

    const id1 = writeCliReopenHandoff(dir, joinUrl, t0)!;
    const argv1 = [
      "/Applications/SuperHive.app/Contents/MacOS/SuperHive",
      `${CLI_REOPEN_HANDOFF_PREFIX}${id1}`,
    ];
    expect(cliReopenHandoffFromArgv(argv1)).toBe(id1);
    expect(resolveArgvDeepLink(argv1, dir, t0 + 100)).toBe(joinUrl);

    const id2 = writeCliReopenHandoff(dir, agentJoinUrl, t0)!;
    expect(cliReopenHandoffFromAdditionalData({ cliReopenHandoff: id2 })).toBe(id2);
    // 即使 Chromium 裁剪了 argv 中的自定义开关，additionalData 也能准确消费交接文件
    expect(
      resolveSecondInstanceDeepLink(
        ["/Applications/SuperHive.app/Contents/MacOS/SuperHive"],
        { cliReopenHandoff: id2 },
        dir,
        t0 + 100,
      ),
    ).toBe(agentJoinUrl);

    // 兼容 Windows / Linux 直接在 argv 中带 superhive://
    expect(resolveArgvDeepLink(["SuperHive.exe", joinUrl], dir, t0)).toBe(joinUrl);
    expect(resolveSecondInstanceDeepLink(["SuperHive.exe", joinUrl], undefined, dir, t0)).toBe(
      joinUrl,
    );
  });

  it("并发清理不误删新鲜的 .tmp-*/.claim-* 临时文件，仅清理超时残留", () => {
    const dir = cliReopenHandoffDir(tempDir());
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpName = `.tmp-${"1".repeat(32)}-${"a".repeat(12)}.json`;
    const claimName = `.claim-${"2".repeat(32)}-${"b".repeat(12)}.json`;
    const tmpPath = path.join(dir, tmpName);
    const claimPath = path.join(dir, claimName);
    // 即使写入尚未落完（0 字节 / 半截 JSON），只要未超 TTL，prune 绝不能误删
    writeFileSync(tmpPath, "", { mode: 0o600 });
    writeFileSync(claimPath, '{"url":"', { mode: 0o600 });
    const afterWrite = Math.max(
      Date.now(),
      Math.ceil(statSync(tmpPath).mtimeMs),
      Math.ceil(statSync(claimPath).mtimeMs),
    );

    expect(pruneCliReopenHandoffs(dir, afterWrite)).toBe(0);
    expect(existsSync(tmpPath)).toBe(true);
    expect(existsSync(claimPath)).toBe(true);

    // 超过 TTL 后作为孤儿残留被清理
    expect(pruneCliReopenHandoffs(dir, afterWrite + CLI_REOPEN_HANDOFF_TTL_MS + 1)).toBe(2);
    expect(existsSync(tmpPath)).toBe(false);
    expect(existsSync(claimPath)).toBe(false);
  });

  it("定向在 openSync 与 writeFileSync 之间插入清理 6/6 不丢文件，写入或改名报错立即清理 .tmp 残留", async () => {
    const buildDir = tempDir();
    const cjsFile = path.join(buildDir, "cli-mode.cjs");
    await esbuild({
      entryPoints: [path.join(import.meta.dirname, "cli-mode.ts")],
      outfile: cjsFile,
      bundle: true,
      platform: "node",
      format: "cjs",
      target: "node20",
      external: ["electron"],
    });

    const req = createRequire(import.meta.url);
    const fsMod = req("node:fs") as typeof import("node:fs");
    const mod = req(cjsFile) as typeof import("./cli-mode.js");

    // 场景 1：在 openSync 创建临时文件后、writeFileSync 写入前强制跑 prune（6/6）
    const dir = cliReopenHandoffDir(tempDir());
    const origWriteFileSync = fsMod.writeFileSync;
    const origRenameSync = fsMod.renameSync;
    let injectedPrunes = 0;
    try {
      fsMod.writeFileSync = ((...args: Parameters<typeof fsMod.writeFileSync>) => {
        injectedPrunes += 1;
        mod.pruneCliReopenHandoffs(dir, Date.now());
        return origWriteFileSync(...args);
      }) as typeof fsMod.writeFileSync;

      for (let i = 0; i < 6; i += 1) {
        const url = `superhive://join?url=${encodeURIComponent(`http://10.0.0.${i + 1}:8787/#r${i}`)}`;
        const id = mod.writeCliReopenHandoff(dir, url, Date.now());
        expect(id).toMatch(/^[0-9a-f]{32}$/);
        expect(mod.consumeCliReopenHandoff(dir, id!, Date.now())).toBe(url);
      }
      expect(injectedPrunes).toBe(6);
      expect(readdirSync(dir)).toEqual([]);

      // 场景 2：writeFileSync 抛出异常，不能遗留 .tmp-* 或 .json
      fsMod.writeFileSync = (() => {
        throw new Error("ENOSPC simulated");
      }) as typeof fsMod.writeFileSync;
      expect(mod.writeCliReopenHandoff(dir, joinUrl, Date.now())).toBeUndefined();
      expect(readdirSync(dir)).toEqual([]);

      // 场景 3：renameSync 抛出异常，同样立即清理 .tmp-* 残留
      fsMod.writeFileSync = origWriteFileSync;
      fsMod.renameSync = (() => {
        throw new Error("EIO simulated");
      }) as typeof fsMod.renameSync;
      expect(mod.writeCliReopenHandoff(dir, agentJoinUrl, Date.now())).toBeUndefined();
      expect(readdirSync(dir)).toEqual([]);

      // 场景 4：消费抢占 .claim-* 成功后 openSync（4 次）与 fstatSync（4 次）抛错，立即清理 .claim-* 0/8 残留
      fsMod.renameSync = origRenameSync;
      const origOpenSync = fsMod.openSync;
      const origFstatSync = fsMod.fstatSync;
      try {
        for (let i = 0; i < 4; i += 1) {
          const id = mod.writeCliReopenHandoff(dir, joinUrl, Date.now())!;
          expect(id).toMatch(/^[0-9a-f]{32}$/);
          fsMod.openSync = ((
            targetPath: Parameters<typeof fsMod.openSync>[0],
            ...rest: unknown[]
          ) => {
            if (String(targetPath).includes(".claim-")) throw new Error("EMFILE simulated");
            return origOpenSync(
              targetPath,
              ...(rest as [
                Parameters<typeof fsMod.openSync>[1],
                Parameters<typeof fsMod.openSync>[2],
              ]),
            );
          }) as typeof fsMod.openSync;
          expect(mod.consumeCliReopenHandoff(dir, id, Date.now())).toBeUndefined();
          fsMod.openSync = origOpenSync;
          expect(readdirSync(dir)).toEqual([]);
        }
        for (let i = 0; i < 4; i += 1) {
          const id = mod.writeCliReopenHandoff(dir, agentJoinUrl, Date.now())!;
          expect(id).toMatch(/^[0-9a-f]{32}$/);
          fsMod.fstatSync = (() => {
            throw new Error("EIO fstat simulated");
          }) as typeof fsMod.fstatSync;
          expect(mod.consumeCliReopenHandoff(dir, id, Date.now())).toBeUndefined();
          fsMod.fstatSync = origFstatSync;
          expect(readdirSync(dir)).toEqual([]);
        }
      } finally {
        fsMod.openSync = origOpenSync;
        fsMod.fstatSync = origFstatSync;
      }
    } finally {
      fsMod.writeFileSync = origWriteFileSync;
      fsMod.renameSync = origRenameSync;
    }
  });

  it("双 Worker 线程并发写入+清理（128 次）零丢失，并发消费同一编号（128 轮）零双读零残留", async () => {
    const buildDir = tempDir();
    const mjsFile = path.join(buildDir, "cli-mode.mjs");
    await esbuild({
      entryPoints: [path.join(import.meta.dirname, "cli-mode.ts")],
      outfile: mjsFile,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node20",
      external: ["electron"],
    });
    const modUrl = pathToFileURL(mjsFile).href;
    const activeWorkers: Worker[] = [];
    const runWorker = <T>(code: string, workerData: Record<string, unknown>): Promise<T> =>
      new Promise((resolve, reject) => {
        const w = new Worker(code, { eval: true, workerData });
        activeWorkers.push(w);
        w.once("message", resolve);
        w.once("error", reject);
        w.once("exit", (exitCode) => {
          if (exitCode !== 0) reject(new Error(`worker exited with ${exitCode}`));
        });
      });

    try {
      // 1. 双线程并发写入与穿插清理（每线程 64 次，共 128 份）
      const writeDir = cliReopenHandoffDir(tempDir());
      const writerCode = `
          import { parentPort, workerData } from "node:worker_threads";
          const mod = await import(workerData.modUrl);
          const out = [];
          for (let i = 0; i < workerData.count; i += 1) {
            const url = "superhive://agent-join?server=" + encodeURIComponent("http://10.0.0.2:8787")
              + "&room=r" + workerData.wid + "_" + i
              + "&name=agent-" + workerData.wid
              + "&token=hvs_tok_" + workerData.wid + "_" + i;
            const id = mod.writeCliReopenHandoff(workerData.dir, url, Date.now());
            if (i % 2 === 0) mod.pruneCliReopenHandoffs(workerData.dir, Date.now());
            out.push({ id, url });
          }
          parentPort.postMessage(out);
        `;

      const [w1, w2] = await Promise.all([
        runWorker<Array<{ id?: string; url: string }>>(writerCode, {
          modUrl,
          dir: writeDir,
          wid: 1,
          count: 64,
        }),
        runWorker<Array<{ id?: string; url: string }>>(writerCode, {
          modUrl,
          dir: writeDir,
          wid: 2,
          count: 64,
        }),
      ]);
      const written = [...w1, ...w2];
      expect(written).toHaveLength(128);
      for (const item of written) {
        expect(item.id).toMatch(/^[0-9a-f]{32}$/);
        expect(consumeCliReopenHandoff(writeDir, item.id!, Date.now())).toBe(item.url);
      }
      expect(readdirSync(writeDir)).toEqual([]);

      // 2. 双线程经 SharedArrayBuffer 屏障同步并发消费同一编号（128 轮，必须 128/128 精确单次命中）
      const consumeDir = cliReopenHandoffDir(tempDir());
      const rounds = 128;
      const ids: string[] = [];
      const urls: string[] = [];
      for (let i = 0; i < rounds; i += 1) {
        const url = `superhive://join?url=${encodeURIComponent(`http://10.0.0.9:8787/#race-${i}`)}`;
        const id = writeCliReopenHandoff(consumeDir, url, Date.now());
        expect(id).toMatch(/^[0-9a-f]{32}$/);
        ids.push(id!);
        urls.push(url);
      }

      const barrier = new SharedArrayBuffer(rounds * 4);
      const consumerCode = `
          import { parentPort, workerData } from "node:worker_threads";
          const mod = await import(workerData.modUrl);
          const sync = new Int32Array(workerData.barrier);
          const got = [];
          for (let i = 0; i < workerData.ids.length; i += 1) {
            if (Atomics.add(sync, i, 1) === 0) {
              while (Atomics.load(sync, i) < 2) {
                /* spin until peer arrives */
              }
            }
            got.push(mod.consumeCliReopenHandoff(workerData.dir, workerData.ids[i], Date.now()) ?? null);
          }
          parentPort.postMessage(got);
        `;
      const [r1, r2] = await Promise.all([
        runWorker<Array<string | null>>(consumerCode, {
          modUrl,
          dir: consumeDir,
          ids,
          barrier,
        }),
        runWorker<Array<string | null>>(consumerCode, {
          modUrl,
          dir: consumeDir,
          ids,
          barrier,
        }),
      ]);

      let doubleReads = 0;
      let misses = 0;
      for (let i = 0; i < rounds; i += 1) {
        const a = r1[i];
        const b = r2[i];
        if (a && b) doubleReads += 1;
        if (!a && !b) misses += 1;
        expect(a ?? b).toBe(urls[i]);
      }
      expect(doubleReads).toBe(0);
      expect(misses).toBe(0);
      expect(readdirSync(consumeDir)).toEqual([]);
    } finally {
      await Promise.allSettled(activeWorkers.map((w) => w.terminate()));
    }
  }, 30_000);
});

describe("forwardCliReopen", () => {
  const bundle = "/Applications/Hive Test.app";
  const executable = bundle + "/Contents/MacOS/SuperHive";
  const joinUrl = "superhive://join?url=http%3A%2F%2F10.0.0.2%3A8787%2F%23kx001%3Finvite%3Dhvi_abc";
  const agentJoinUrl =
    "superhive://agent-join?server=http%3A%2F%2F10.0.0.2%3A8787&room=kx001&name=caibao-claude&token=hvs_secret_token_999";

  // 用独立事件源和临时交接目录模拟无窗口的 CLI；测试不能真的打开用户安装的桌面端。
  function fixture(
    platform: NodeJS.Platform,
    packaged: boolean,
    exe = executable,
    extra: {
      timeoutMs?: number;
      env?: NodeJS.ProcessEnv;
      handoffDir?: string | null;
      now?: () => number;
    } = {},
  ) {
    const app = Object.assign(new EventEmitter(), {
      isPackaged: packaged,
      isReady: (): boolean => true,
    });
    const run = vi.fn<CliReopenRunner>();
    const handoffDir =
      extra.handoffDir === null ? undefined : (extra.handoffDir ?? cliReopenHandoffDir(tempDir()));
    forwardCliReopen(app, platform, exe, {
      run,
      ...(handoffDir !== undefined ? { handoffDir } : {}),
      ...(extra.timeoutMs !== undefined ? { timeoutMs: extra.timeoutMs } : {}),
      ...(extra.now !== undefined ? { now: extra.now } : {}),
      env: () =>
        extra.env ?? {
          HOME: "/Users/test",
          PATH: "/custom/agent/bin:/usr/bin",
          HTTP_PROXY: "http://127.0.0.1:7890",
          GEMINI_API_KEY: "gem-secret",
          HIVE_AGENT_TOKEN: "secret-tok",
          HIVE_SUPERVISOR_PID: "1234",
          SUPERHIVE_DESKTOP_DATA_DIR: "/tmp/hive-iso",
        },
    });
    return { app, run, handoffDir };
  }

  function emitOpenUrl(app: EventEmitter, url: string) {
    const event = { preventDefault: vi.fn() };
    app.emit("open-url", event, url);
    return event;
  }

  it("CLI 自己启动和获得焦点都不打开窗口；重新打开时只传当前应用路径和白名单重构后的干净环境", () => {
    const { app, run } = fixture("darwin", true);
    // 首次启动期间的激活不能反过来启动桌面端。
    app.isReady = () => false;
    app.emit("activate");
    app.isReady = () => true;
    app.emit("ready");
    app.emit("did-become-active");
    expect(run).not.toHaveBeenCalled();

    app.emit("activate");
    expect(run).toHaveBeenCalledExactlyOnceWith(
      "/usr/bin/open",
      ["-n", bundle],
      {
        timeoutMs: CLI_REOPEN_TIMEOUT_MS,
        env: {
          PATH: DEFAULT_MAC_SYSTEM_PATH,
          HOME: "/Users/test",
          SUPERHIVE_DESKTOP_DATA_DIR: "/tmp/hive-iso",
        },
      },
      expect.any(Function),
    );
  });

  it("合并尚未完成的打开请求，失败和成功后都可以再次打开", () => {
    const { app, run } = fixture("darwin", true);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    app.emit("activate");
    app.emit("activate");
    expect(run).toHaveBeenCalledTimes(1);

    run.mock.calls[0]![3](new Error("open failed"));
    expect(log).toHaveBeenCalledTimes(1);

    app.emit("activate");
    run.mock.calls[1]![3](null);
    app.emit("activate");
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("子进程超时后释放锁并允许重试，迟到的旧回调不影响新请求", () => {
    vi.useFakeTimers();
    const { app, run } = fixture("darwin", true, executable, { timeoutMs: 5_000 });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    app.emit("activate");
    app.emit("activate");
    expect(run).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(5_000);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![1]).toContain("timed out after 5000ms");

    // 超时后可以立刻发起新请求
    app.emit("activate");
    expect(run).toHaveBeenCalledTimes(2);

    // 第一次卡住的回调迟到时，不能把第二次进行中的请求解锁
    run.mock.calls[0]![3](null);
    app.emit("activate");
    expect(run).toHaveBeenCalledTimes(2);

    // 第二次正常结束后才允许第三次
    run.mock.calls[1]![3](null);
    app.emit("activate");
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("同步抛出异常时记录错误并释放状态，不向外抛未捕获异常", () => {
    const { app, run } = fixture("darwin", true);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    run.mockImplementationOnce(() => {
      throw new Error("spawn EACCES");
    });

    expect(() => app.emit("activate")).not.toThrow();
    expect(log).toHaveBeenCalledWith(
      "[superhive-desktop] failed to reopen desktop:",
      "spawn EACCES",
    );

    // 释放后可以正常重试
    app.emit("activate");
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("open-url 绝不把完整邀请链接或令牌放进 --args，只传一次性交接编号且桌面可安全消费", () => {
    const { app, run, handoffDir } = fixture("darwin", true);
    // ready 之前就到达的 open-url（will-finish-launching 阶段）也必须转交
    app.isReady = () => false;
    const preEvent = emitOpenUrl(app, `  ${agentJoinUrl.replace("superhive:", "SUPERHIVE:")}  `);
    expect(preEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(1);

    const passedArgs = run.mock.calls[0]![1];
    expect(passedArgs.slice(0, 3)).toEqual(["-n", bundle, "--args"]);
    expect(passedArgs[3]).toMatch(/^--superhive-reopen-handoff=[0-9a-f]{32}$/);
    // 启动参数里绝不含完整链接、域名、房间号或令牌
    const joinedArgs = passedArgs.join(" ");
    expect(joinedArgs).not.toContain("superhive://");
    expect(joinedArgs).not.toContain("hvs_secret_token_999");
    expect(joinedArgs).not.toContain("10.0.0.2");
    expect(joinedArgs).not.toContain("kx001");

    // 桌面主进程按启动参数消费交接文件即可拿到完整规范化链接，且文件立即删除
    expect(resolveArgvDeepLink(passedArgs, handoffDir!)).toBe(agentJoinUrl);
    expect(readdirSync(handoffDir!)).toEqual([]);
    run.mock.calls[0]![3](null);

    // 非法 URL（含编码后超长）：同样 preventDefault，但绝不调用 /usr/bin/open
    app.isReady = () => true;
    const expandedTooLong = `superhive://join?url=http%3A%2F%2F10.0.0.2%3A8787%2F%23r1&note=${"测".repeat(560)}`;
    for (const bad of [
      "file:///etc/passwd",
      "superhive://evil?x=1",
      "--superhive-cli",
      `${joinUrl}\n--evil`,
      expandedTooLong,
    ]) {
      const ev = emitOpenUrl(app, bad);
      expect(ev.preventDefault).toHaveBeenCalledTimes(1);
    }
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("open-url 拉起失败时立即删除未消费交接文件，且未配置安全交接目录时绝不退回明文 argv", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { app, run, handoffDir } = fixture("darwin", true);
    emitOpenUrl(app, agentJoinUrl);
    expect(readdirSync(handoffDir!)).toHaveLength(1);
    run.mock.calls[0]![3](
      new Error(
        `Command failed: /usr/bin/open -n ${bundle} --args ${agentJoinUrl}\nLSOpenURLs failed`,
      ),
    );
    expect(readdirSync(handoffDir!)).toEqual([]);
    const logged = String(log.mock.calls[0]![1]);
    expect(logged).toContain("LSOpenURLs failed");
    expect(logged).not.toContain("hvs_secret_token_999");

    // 没有交接目录时拒绝明文退化
    const noDir = fixture("darwin", true, executable, { handoffDir: null });
    emitOpenUrl(noDir.app, joinUrl);
    expect(noDir.run).not.toHaveBeenCalled();
  });

  it("open 超时或未消费时配 .unref() TTL 到期定时主动清理交接文件，减少残留窗口", () => {
    vi.useFakeTimers();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { app, run, handoffDir } = fixture("darwin", true, executable, { timeoutMs: 5_000 });

    // 场景 1：open 超时后暂留交接文件给慢启动桌面消费，满 TTL（60s）自动删除
    emitOpenUrl(app, agentJoinUrl);
    expect(readdirSync(handoffDir!)).toHaveLength(1);
    vi.advanceTimersByTime(5_000);
    expect(log).toHaveBeenCalledTimes(1);
    expect(readdirSync(handoffDir!)).toHaveLength(1);

    vi.advanceTimersByTime(CLI_REOPEN_HANDOFF_TTL_MS - 5_001);
    expect(readdirSync(handoffDir!)).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(readdirSync(handoffDir!)).toEqual([]);

    // 场景 2：open 返回成功但桌面端崩溃未消费，满 TTL 后同样自动清理
    emitOpenUrl(app, joinUrl);
    run.mock.calls[1]![3](null);
    expect(readdirSync(handoffDir!)).toHaveLength(1);
    vi.advanceTimersByTime(CLI_REOPEN_HANDOFF_TTL_MS);
    expect(readdirSync(handoffDir!)).toEqual([]);
  });

  it("activate 进行中到达的 open-url 排队转交，相邻重复（A→A / A→B→B）和冗余 activate 合并", () => {
    const { app, run, handoffDir } = fixture("darwin", true);
    app.emit("activate");
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]![1]).toEqual(["-n", bundle]);

    // activate 还没结束时来了两次相邻相同深链接：合并为 1 条
    emitOpenUrl(app, joinUrl);
    emitOpenUrl(app, joinUrl);
    expect(run).toHaveBeenCalledTimes(1);

    // activate 结束 → 立刻转交第一条深链接
    run.mock.calls[0]![3](null);
    expect(run).toHaveBeenCalledTimes(2);
    expect(resolveArgvDeepLink(run.mock.calls[1]![1], handoffDir!)).toBe(joinUrl);

    // 深链接转交期间又来 activate 或相邻重复的同一 URL（A→A）→ 合并，不重复拉起
    app.emit("activate");
    emitOpenUrl(app, joinUrl);
    expect(run).toHaveBeenCalledTimes(2);

    // 接着改选另一条并连续重复两次（A→B→B）→ 只排队 1 次 B
    emitOpenUrl(app, agentJoinUrl);
    emitOpenUrl(app, agentJoinUrl);
    run.mock.calls[1]![3](null);
    expect(run).toHaveBeenCalledTimes(3);
    expect(resolveArgvDeepLink(run.mock.calls[2]![1], handoffDir!)).toBe(agentJoinUrl);

    // 完成后再次点击同一深链接仍可转交
    run.mock.calls[2]![3](null);
    emitOpenUrl(app, joinUrl);
    expect(run).toHaveBeenCalledTimes(4);
    expect(resolveArgvDeepLink(run.mock.calls[3]![1], handoffDir!)).toBe(joinUrl);
  });

  it("CLI 等待首次 open 时连续改选 A→B→A 与 B→A→B 均保留末次选择，且连续重复 A→A 仍正确合并（各 32 组）", () => {
    for (let i = 0; i < 16; i += 1) {
      const linkA = `superhive://agent-join?server=http%3A%2F%2F10.0.0.${i + 1}%3A8787&room=ra-${i}&name=bot-${i}&token=hvs_tok_a_${i}_1234`;
      const linkB = `superhive://join?url=${encodeURIComponent(`http://10.0.1.${i + 1}:8787/#rb-${i}?invite=hvi_${i}`)}`;

      // 1) A → B → A 与 B → A → B（共 32 组）
      for (const [first, second, third] of [
        [linkA, linkB, linkA],
        [linkB, linkA, linkB],
      ] as const) {
        const { app, run, handoffDir } = fixture("darwin", true);
        emitOpenUrl(app, first);
        emitOpenUrl(app, second);
        emitOpenUrl(app, third);

        const delivered: string[] = [];
        for (let idx = 0; idx < run.mock.calls.length; idx += 1) {
          delivered.push(resolveArgvDeepLink(run.mock.calls[idx]![1], handoffDir!)!);
          run.mock.calls[idx]![3](null);
        }
        expect(delivered).toEqual([first, second, third]);
        expect(delivered.at(-1)).toBe(third);
      }

      // 2) 相邻重复 A → A 与 B → B（共 32 组）仍合并为 1 次
      for (const same of [linkA, linkB]) {
        const { app, run, handoffDir } = fixture("darwin", true);
        emitOpenUrl(app, same);
        emitOpenUrl(app, same);
        expect(run).toHaveBeenCalledTimes(1);
        expect(resolveArgvDeepLink(run.mock.calls[0]![1], handoffDir!)).toBe(same);
        run.mock.calls[0]![3](null);
        expect(run).toHaveBeenCalledTimes(1);
      }
    }
  });

  it("open-url 队列超限时丢弃多余请求，防止洪泛", () => {
    const { app, run } = fixture("darwin", true);
    emitOpenUrl(app, joinUrl);
    for (let i = 0; i < 20; i += 1) {
      emitOpenUrl(
        app,
        `superhive://join?url=${encodeURIComponent(`http://10.0.0.${i + 1}:8787/`)}`,
      );
    }
    let idx = 0;
    while (idx < run.mock.calls.length) {
      run.mock.calls[idx]![3](null);
      idx += 1;
    }
    // 1 条进行中 + 最多 8 条排队 = 9 次
    expect(run).toHaveBeenCalledTimes(9);
  });

  it("开发版、非 Mac 和找不到合法绝对应用包的 CLI 都不接管打开和深链接请求", () => {
    for (const { app, run } of [
      fixture("darwin", false),
      fixture("darwin", true, "/usr/local/bin/node"),
      fixture("darwin", true, "-relative.app/Contents/MacOS/SuperHive"),
      fixture("linux", true),
      fixture("win32", true),
    ]) {
      app.emit("activate");
      emitOpenUrl(app, joinUrl);
      expect(run).not.toHaveBeenCalled();
    }
  });
});

describe("冷启动深链接收时序（DeepLinkQueue / LocalPageNavigator / JoinRequestDelivery）", () => {
  it("冷启动中途连续到达多个邀请时严格按到达顺序派发，旧启动邀请绝不覆盖新邀请（24 组排列全通过）", () => {
    const urls = [
      "superhive://join?url=http%3A%2F%2F10.0.0.1%3A8787%2F%23room-a",
      "superhive://join?url=http%3A%2F%2F10.0.0.2%3A8787%2F%23room-b",
      "superhive://join?url=http%3A%2F%2F10.0.0.3%3A8787%2F%23room-c",
      "superhive://join?url=http%3A%2F%2F10.0.0.4%3A8787%2F%23room-d",
    ];
    // 生成全部 4! = 24 组全排列，模拟 1 条冷启动初始链接 + 3 条启动中途 second-instance/open-url 链接
    const perms: string[][] = [];
    const build = (rest: string[], prefix: string[]) => {
      if (rest.length === 0) {
        perms.push(prefix);
        return;
      }
      for (let i = 0; i < rest.length; i += 1) {
        build([...rest.slice(0, i), ...rest.slice(i + 1)], [...prefix, rest[i]!]);
      }
    };
    build(urls, []);
    expect(perms).toHaveLength(24);

    for (const seq of perms) {
      const handled: string[] = [];
      const queue = new DeepLinkQueue((raw) => handled.push(raw), seq[0]);
      for (const arriving of seq.slice(1)) queue.receive(arriving);
      expect(handled).toEqual([]);
      queue.start();
      // 初始链接排最前，最后处理的永远是最后点击的新邀请
      expect(handled).toEqual(seq);
      expect(handled.at(-1)).toBe(seq.at(-1));
    }
  });

  it("冷启动及异步写入本机 Cookie 期间打开本机房间深链，首页绝不覆盖目标房间（6 组时序全通过）", async () => {
    const homeUrl = "http://127.0.0.1:8787/";
    const roomA = "http://127.0.0.1:8787/#room-a";
    const roomB = "http://127.0.0.1:8787/#room-b";

    // 场景 1-3：冷启动 boot() 等待 loadHome 完成（cookie 写完 + 首页加载安排完）后再 start() 派发本机房间
    for (const targets of [[roomA], [roomA, roomB], [roomB, roomA]]) {
      const nav = new LocalPageNavigator();
      const loaded: string[] = [];
      let cookieWritten = false;
      const queue = new DeepLinkQueue((url) => {
        void nav.loadTarget(() => {
          expect(cookieWritten).toBe(true);
          loaded.push(url);
        });
      }, targets[0]);
      for (const extra of targets.slice(1)) queue.receive(extra);

      await nav.loadHome(
        async () => {
          await new Promise((r) => setTimeout(r, 5));
          cookieWritten = true;
          return true;
        },
        () => loaded.push(homeUrl),
      );
      queue.start();
      await Promise.resolve();
      expect(loaded.at(-1)).toBe(targets.at(-1));
    }

    // 场景 4-6：openHive 正在异步写 Cookie 期间中途到达 1~2 条本机深链，取消滞后的首页并只落最后目标房间
    for (const targets of [[roomA], [roomA, roomB], [roomB, roomA]]) {
      const nav = new LocalPageNavigator();
      const loaded: string[] = [];
      let cookieWritten = false;
      let finishCookie!: (ok: boolean) => void;
      const homeTask = nav.loadHome(
        () =>
          new Promise<boolean>((resolve) => {
            finishCookie = (ok) => {
              cookieWritten = ok;
              resolve(ok);
            };
          }),
        () => loaded.push(homeUrl),
      );
      const targetTasks = targets.map((url) =>
        nav.loadTarget(() => {
          expect(cookieWritten).toBe(true);
          loaded.push(url);
        }),
      );
      finishCookie(true);
      await Promise.all([homeTask, ...targetTasks]);
      expect(loaded).toEqual([targets.at(-1)]);
    }
  });

  it("首次填用户名页面先发 appReady 时不提前清空 Agent 邀请，等 JoinRemoteHost 挂上监听后再派发", () => {
    const delivered: Array<{ kind: "agent"; name: string }> = [];
    const delivery = new JoinRequestDelivery<{ kind: "agent"; name: string }>((req) => {
      delivered.push(req);
      return true;
    });

    const invite = { kind: "agent" as const, name: "rd-claude" };
    delivery.request(invite);
    expect(delivery.hasPending()).toBe(true);

    // 首次填用户名阶段：页面调用 ready() 撤下启动画面，但 JoinRemoteHost 还没挂载
    delivery.setPageReady(true);
    expect(delivered).toEqual([]);
    expect(delivery.hasPending()).toBe(true);

    // 期间页面刷新也保留未消费邀请
    delivery.resetPage();
    delivery.setPageReady(true);
    expect(delivered).toEqual([]);
    expect(delivery.hasPending()).toBe(true);

    // 用户填完名字进入主界面，JoinRemoteHost 挂载并通过 preload 上报 joinRequestListen(true)
    delivery.setListenerReady(true);
    expect(delivered).toEqual([invite]);
    expect(delivery.hasPending()).toBe(false);

    // 监听器已就绪后，后续请求直接派发
    const invite2 = { kind: "agent" as const, name: "rd-codex" };
    delivery.request(invite2);
    expect(delivered).toEqual([invite, invite2]);
    expect(delivery.hasPending()).toBe(false);

    // 显式取消暂存请求
    delivery.resetPage();
    delivery.request({ kind: "agent", name: "rd-canceled" });
    expect(delivery.hasPending()).toBe(true);
    expect(delivery.cancelPending()).toBe(true);
    expect(delivery.hasPending()).toBe(false);
    expect(delivery.cancelPending()).toBe(false);
  });

  it("混合类型邀请（Agent / 普通远程 / 本机房间）全排列互斥，最终弹窗永远只显示最新邀请（24/24）", async () => {
    const localOrigin = "http://127.0.0.1:8787";
    const items = [
      {
        label: "agent-a",
        url: "superhive://agent-join?server=http%3A%2F%2F10.0.0.1%3A8787&room=r-a&name=bot-a&token=hvs_tok_a_1234",
      },
      {
        label: "remote-b",
        url: "superhive://join?url=http%3A%2F%2F10.0.0.2%3A8787%2F%23room-b%3Finvite%3Dhvi_b",
      },
      {
        label: "agent-c",
        url: "superhive://agent-join?server=http%3A%2F%2F10.0.0.3%3A8787&room=r-c&name=bot-c&token=hvs_tok_c_1234",
      },
      {
        label: "remote-d",
        url: "superhive://join?url=http%3A%2F%2F10.0.0.4%3A8787%2F%23room-d%3Finvite%3Dhvi_d",
      },
    ];

    const perms: Array<typeof items> = [];
    const build = (rest: typeof items, prefix: typeof items) => {
      if (rest.length === 0) {
        perms.push(prefix);
        return;
      }
      for (let i = 0; i < rest.length; i += 1) {
        build([...rest.slice(0, i), ...rest.slice(i + 1)], [...prefix, rest[i]!]);
      }
    };
    build(items, []);
    expect(perms).toHaveLength(24);

    for (const seq of perms) {
      let dialogState: { kind: "paste"; url: string } | { kind: "agent"; roomId?: string } | null =
        null;
      let confirmFallbacks = 0;
      let inviteSeq = 0;
      const prompts = new PagePrompts({
        hasWindow: () => true,
        send: (prompt: PagePrompt) => {
          if (prompt.kind === "join") {
            dialogState = { kind: "paste", url: prompt.url };
            prompts.answer({ id: prompt.id, result: "started" });
          }
          return true;
        },
      });
      const delivery = new JoinRequestDelivery<JoinRequest>((req) => {
        if (req.kind === "agent") {
          dialogState = { kind: "agent", ...(req.roomId ? { roomId: req.roomId } : {}) };
        }
        return true;
      });
      const pendingOffers: Promise<void>[] = [];
      const queue = new DeepLinkQueue((raw) => {
        const parsed = parseDeepLink(raw);
        if (!parsed) return;
        if (parsed.kind === "open") {
          const mySeq = ++inviteSeq;
          delivery.cancelPending();
          prompts.cancelScope("invite");
          pendingOffers.push(
            prompts.ask({ kind: "join", url: parsed.url }, { scope: "invite" }).then((outcome) => {
              if (mySeq !== inviteSeq) return;
              if (!outcome.handled) confirmFallbacks += 1;
            }),
          );
        } else {
          inviteSeq += 1;
          prompts.cancelScope("invite");
          delivery.request({
            kind: "agent",
            server: parsed.server,
            roomId: parsed.roomId,
            name: parsed.name,
            token: parsed.token,
          });
        }
      }, seq[0]!.url);
      for (const next of seq.slice(1)) queue.receive(next.url);

      queue.start();
      // 模拟 main.ts:1113-1120 页面就绪固定顺序：先 pagePrompts.ready()，再 joinDelivery.setPageReady(true)
      prompts.listen(true);
      delivery.setListenerReady(true);
      prompts.ready();
      delivery.setPageReady(true);
      await Promise.all(pendingOffers);

      expect(confirmFallbacks).toBe(0);
      const last = parseDeepLink(seq.at(-1)!.url)!;
      if (last.kind === "open") {
        expect(dialogState).toEqual({ kind: "paste", url: last.url });
      } else {
        expect(dialogState).toEqual({ kind: "agent", roomId: last.roomId });
      }
    }

    // 补充验证：旧远程/Agent 邀请后收到本机房间深链，取消旧邀请只打开本机房间
    const localLoaded: string[] = [];
    const nav = new LocalPageNavigator();
    const prompts = new PagePrompts({ hasWindow: () => true, send: () => true });
    const delivery = new JoinRequestDelivery<JoinRequest>(() => true);
    delivery.request({
      kind: "agent",
      server: "http://10.0.0.1:8787",
      roomId: "old",
      name: "bot",
      token: "hvs_old_1234",
    });
    const oldJoin = prompts.ask(
      { kind: "join", url: "http://10.0.0.2:8787/#old" },
      { scope: "invite" },
    );
    // 本机房间邀请到达
    delivery.cancelPending();
    prompts.cancelScope("invite");
    await nav.loadTarget(() => {
      localLoaded.push(`${localOrigin}/#local-target`);
    });
    expect(delivery.hasPending()).toBe(false);
    expect(await oldJoin).toEqual({ handled: true, result: "canceled" });
    expect(localLoaded).toEqual([`${localOrigin}/#local-target`]);
  });

  it("同地址接管等待 Cookie 期间打开本机房间深链，强制整页重载收起加载层并投递后续 Agent 邀请（8/8），日常切房保持同文档", async () => {
    expect(
      isSameDocumentNavigation("http://127.0.0.1:8787/#old", "http://127.0.0.1:8787/#new"),
    ).toBe(true);
    expect(isSameDocumentNavigation("http://127.0.0.1:8787/", "http://127.0.0.1:8787/#new")).toBe(
      true,
    );
    expect(isSameDocumentNavigation("http://127.0.0.1:8787/#old", "http://127.0.0.1:8787/")).toBe(
      false,
    );
    expect(
      isSameDocumentNavigation("http://127.0.0.1:8788/#old", "http://127.0.0.1:8787/#new"),
    ).toBe(false);
    expect(isSameDocumentNavigation("", "http://127.0.0.1:8787/#new")).toBe(false);

    for (let round = 0; round < 8; round += 1) {
      let currentUrl = `http://127.0.0.1:8787/#old-${round}`;
      let splashVisible = false;
      let fullReloads = 0;
      let sameDocJumps = 0;
      const deliveredToNewPage: JoinRequest[] = [];

      const nav = new LocalPageNavigator();
      const prompts = new PagePrompts({ hasWindow: () => true, send: () => true });
      const delivery = new JoinRequestDelivery<JoinRequest>((req) => {
        deliveredToNewPage.push(req);
        return true;
      });

      const webContents = {
        isDestroyed: () => false,
        getURL: () => currentUrl,
        loadURL: async (url: string) => {
          const sameDoc = isSameDocumentNavigation(currentUrl, url);
          currentUrl = url;
          if (sameDoc) {
            sameDocJumps += 1;
            // 同文档 #hash 跳转不会重新挂载页面、也不会触发 appReady
            return;
          }
          fullReloads += 1;
          nav.markNavigationStarted();
          nav.markNavigationCommitted();
          prompts.reset();
          delivery.resetPage();
        },
        reload: () => {
          fullReloads += 1;
          // 真正的整页重载：触发 !isSameDocument 与 did-navigate 提交，随后新页面加载完成并发出 appReady + joinRequestListen
          nav.markNavigationStarted();
          prompts.reset();
          delivery.resetPage();
          queueMicrotask(() => {
            nav.markNavigationCommitted();
            if (!nav.markPageReady()) return;
            splashVisible = false;
            prompts.listen(true);
            prompts.ready();
            delivery.setListenerReady(true);
            delivery.setPageReady(true);
          });
        },
      };

      // 初始旧页面已就绪
      nav.markPageReady();
      prompts.listen(true);
      prompts.ready();
      delivery.setListenerReady(true);
      delivery.setPageReady(true);

      // 同地址接管触发 showSplash()：盖上加载层并重置状态
      splashVisible = true;
      nav.markReloadRequired();
      prompts.reset();
      delivery.resetPage();

      let finishCookie!: () => void;
      const homeTask = nav.loadHome(
        () =>
          new Promise<boolean>((resolve) => {
            finishCookie = () => resolve(true);
          }),
        (_cookieReady, forceReload, isCurrent) => {
          void navigateLocalPage(webContents, "http://127.0.0.1:8787/", forceReload, isCurrent);
        },
      );

      // 等待 Cookie 期间收到同源本机房间 /#new 深链
      const targetUrl = `http://127.0.0.1:8787/#new-${round}`;
      const targetTask = nav.loadTarget((forceReload, isCurrent) =>
        navigateLocalPage(webContents, targetUrl, forceReload, isCurrent),
      );

      finishCookie();
      await Promise.all([homeTask, targetTask]);
      await Promise.resolve();

      // 加载层已收起、页面落地到 /#new 且触发了真正的整页重载
      expect(currentUrl).toBe(targetUrl);
      expect(fullReloads).toBe(1);
      expect(splashVisible).toBe(false);
      expect(nav.requiresFullReload()).toBe(false);

      // 随后收到的 Agent 邀请能够正常立即送达
      const followUp: JoinRequest = {
        kind: "agent",
        server: "http://10.0.0.8:8787",
        roomId: `after-takeover-${round}`,
        name: "rd-claude",
        token: `hvs_after_${round}_1234`,
      };
      delivery.request(followUp);
      expect(deliveredToNewPage).toEqual([followUp]);

      // 日常使用（无加载层/接管）切换本机房间：保持同文档快速切换，不额外 reload
      const reloadsBeforeNormal = fullReloads;
      const sameDocBeforeNormal = sameDocJumps;
      await nav.loadTarget((forceReload, isCurrent) =>
        navigateLocalPage(
          webContents,
          `http://127.0.0.1:8787/#normal-${round}`,
          forceReload,
          isCurrent,
        ),
      );
      expect(currentUrl).toBe(`http://127.0.0.1:8787/#normal-${round}`);
      expect(fullReloads).toBe(reloadsBeforeNormal);
      expect(sameDocJumps).toBe(sameDocBeforeNormal + 1);
    }
  });

  it("首次填名退回的 confirmRemote(A) 在刷新并收到新邀请 B 时被取消不再重现，且不误伤无关退出确认与检查更新（8/8）", async () => {
    for (let round = 0; round < 8; round += 1) {
      const sentPrompts: PagePrompt[] = [];
      const deliveredJoins: JoinRequest[] = [];
      let inviteSeq = 0;
      let joinDialogMounted = false;
      let openedRemote = 0;

      const prompts = new PagePrompts({
        hasWindow: () => true,
        send: (prompt: PagePrompt) => {
          sentPrompts.push(prompt);
          if (prompt.kind === "join" && !joinDialogMounted) {
            prompts.answer({ id: prompt.id, result: "unsupported" });
          }
          return true;
        },
      });
      const delivery = new JoinRequestDelivery<JoinRequest>((req) => {
        deliveredJoins.push(req);
        return true;
      });

      // 首次填名页：页面已 ready、prompts 在接，但 JoinRemoteHost 未挂载
      prompts.listen(true);
      prompts.ready();
      delivery.setPageReady(true);

      // 收到普通远程邀请 A → 面板未挂载 → 退回 confirmRemote(A)（挂 invite 作用域）
      const seqA = ++inviteSeq;
      delivery.cancelPending();
      prompts.cancelScope("invite");
      const offerA = (async () => {
        const joinOutcome = await prompts.ask(
          { kind: "join", url: `http://10.0.0.1:8787/#old-${round}` },
          { scope: "invite" },
        );
        if (seqA !== inviteSeq || joinOutcome.handled) return;
        const confirmOutcome = await prompts.ask(
          {
            kind: "confirm",
            texts: {
              zh: { title: `加入 #old-${round}`, confirmLabel: "加入", cancelLabel: "取消" },
              en: { title: `Join #old-${round}`, confirmLabel: "Join", cancelLabel: "Cancel" },
            },
          },
          { scope: "invite" },
        );
        if (seqA !== inviteSeq) return;
        if (confirmOutcome.handled && confirmOutcome.result === "confirmed") openedRemote += 1;
      })();

      await Promise.resolve();
      expect(sentPrompts.map((p) => p.kind)).toEqual(["join", "confirm"]);

      // 同时挂一个无关的退出确认（无 invite scope）与 update-check
      const quitConfirm = prompts.ask({
        kind: "confirm",
        texts: {
          zh: { title: "退出后 Hive 会停止", confirmLabel: "退出", cancelLabel: "取消" },
          en: { title: "Quit?", confirmLabel: "Quit", cancelLabel: "Cancel" },
        },
      });
      const updateCheck = prompts.ask({ kind: "update-check" });

      // 模拟页面刷新：reset 重新排队未回答请求
      sentPrompts.length = 0;
      prompts.reset();
      delivery.resetPage();

      // 刷新期间收到新的 Agent 邀请 B：必须连带取消邀请派生的旧 confirmRemote(A)
      inviteSeq += 1;
      prompts.cancelScope("invite");
      const inviteB: JoinRequest = {
        kind: "agent",
        server: "http://10.0.0.2:8787",
        roomId: `new-agent-${round}`,
        name: "bot-b",
        token: `hvs_b_${round}_1234`,
      };
      delivery.request(inviteB);

      // 新页面加载完成并挂载 JoinRemoteHost
      joinDialogMounted = true;
      prompts.listen(true);
      delivery.setListenerReady(true);
      prompts.ready();
      delivery.setPageReady(true);
      await offerA;

      // 新页面绝不重现旧邀请 A 的确认框，只收到 Agent B 及无关的退出确认/检查更新
      expect(sentPrompts.map((p) => p.kind)).toEqual(["confirm", "update-check"]);
      expect(sentPrompts[0]?.kind === "confirm" ? sentPrompts[0].texts.zh.title : "").toBe(
        "退出后 Hive 会停止",
      );
      expect(deliveredJoins).toEqual([inviteB]);
      expect(openedRemote).toBe(0);

      // 收尾无关请求
      prompts.answer({ id: sentPrompts[0]!.id, result: "canceled" });
      prompts.answer({ id: sentPrompts[1]!.id, result: "started" });
      expect(await quitConfirm).toEqual({ handled: true, result: "canceled" });
      expect(await updateCheck).toEqual({ handled: true, result: "started" });
    }
  });

  it("showSplash() 服务切换等待 Cookie 写入期间到达的 Agent 邀请绝不发给旧页面，新页面 8/8 完整收到", async () => {
    for (let round = 0; round < 8; round += 1) {
      const oldPageReceived: JoinRequest[] = [];
      const newPageReceived: JoinRequest[] = [];
      let activePage: "old" | "new" = "old";

      const prompts = new PagePrompts({ hasWindow: () => true, send: () => true });
      const delivery = new JoinRequestDelivery<JoinRequest>((req) => {
        if (activePage === "old") oldPageReceived.push(req);
        else newPageReceived.push(req);
        return true;
      });
      const nav = new LocalPageNavigator();

      // 旧页面已经就绪并挂好监听
      prompts.listen(true);
      prompts.ready();
      delivery.setListenerReady(true);
      delivery.setPageReady(true);

      // 切服 / 接管触发 showSplash()：必须同步重置 pagePrompts 和 joinDelivery（此时尚未导航！）
      prompts.reset();
      delivery.resetPage();

      let finishCookie!: () => void;
      const openTask = nav.loadHome(
        () =>
          new Promise<boolean>((resolve) => {
            finishCookie = () => resolve(true);
          }),
        () => {
          // did-start-navigation 发生在 Cookie 写完、loadURL 开始时
          activePage = "new";
          prompts.reset();
          delivery.resetPage();
        },
      );

      // 在等待 Cookie 写入期间（old 页面尚未被 loadURL 替换）收到 Agent 邀请
      const invite: JoinRequest = {
        kind: "agent",
        server: "http://10.0.0.5:8787",
        roomId: `switch-${round}`,
        name: "rd-claude",
        token: `hvs_switch_${round}_1234`,
      };
      delivery.request(invite);

      // 旧页面绝不能收到这条邀请
      expect(oldPageReceived).toEqual([]);
      expect(delivery.hasPending()).toBe(true);

      // Cookie 写完并切到新页面、新页面就绪并挂上监听后收到邀请
      finishCookie();
      await openTask;
      delivery.setListenerReady(true);
      delivery.setPageReady(true);

      expect(oldPageReceived).toEqual([]);
      expect(newPageReceived).toEqual([invite]);
      expect(delivery.hasPending()).toBe(false);
    }

    // 核对 main.ts 生产接线与单测保持一致
    const mainSource = readFileSync(path.join(import.meta.dirname, "main.ts"), "utf8");
    const showSplashMatch = mainSource.match(
      /function showSplash\([\s\S]*?^\s*localNav\.markReloadRequired\(\);[\s\S]*?^\s*pagePrompts\.reset\(\);[\s\S]*?^\s*joinDelivery\.resetPage\(\);/m,
    );
    expect(showSplashMatch).not.toBeNull();
    expect(mainSource).toMatch(
      /function sendJoinRequest\([\s\S]*?pagePrompts\.cancelScope\("invite"\);[\s\S]*?joinDelivery\.request\(request\);/,
    );
    expect(mainSource).toMatch(
      /async function offerJoin\([\s\S]*?joinDelivery\.cancelPending\(\);[\s\S]*?pagePrompts\.cancelScope\("invite"\);[\s\S]*?\{\s*scope:\s*"invite"\s*\}/,
    );
    expect(mainSource).toMatch(/async function confirmRemote\([\s\S]*?\{\s*scope:\s*"invite"\s*\}/);
    expect(mainSource).toMatch(
      /ipcMain\.on\(IPC\.appReady[\s\S]*?if \(!localNav\.markPageReady\(\)\) return;/,
    );
    expect(mainSource).toMatch(
      /ipcMain\.on\(IPC\.promptListen[\s\S]*?!localNav\.canAcceptPageSignals\(\)/,
    );
    expect(mainSource).toMatch(
      /ipcMain\.on\(IPC\.joinRequestListen[\s\S]*?!localNav\.canAcceptPageSignals\(\)/,
    );
    expect(mainSource).toMatch(/did-start-navigation[\s\S]*?localNav\.markNavigationStarted\(\);/);
    expect(mainSource).toMatch(
      /webContents\.on\("did-navigate"[\s\S]*?localNav\.markNavigationCommitted\(\);[\s\S]*?recoverSplashForRetry\(\);/,
    );
    expect(mainSource).toMatch(
      /did-finish-load[\s\S]*?const loadGen = localNav\.loadingGeneration\(\);[\s\S]*?if \(!localNav\.markPageReady\(loadGen\)\) return;/,
    );
    expect(mainSource).toMatch(/localNav\.deferFailureIfRetrying\(reason\)/);
    expect(mainSource).toMatch(/contents\.send\(IPC\.promptCancel,\s*id\)/);
    expect(mainSource).toMatch(
      /function openRemote\([\s\S]*?localNav\.rememberTargetUrl\(target\.url\);[\s\S]*?loadLocalPage\(/,
    );
    expect(mainSource).toMatch(
      /async function openHive\([\s\S]*?localNav\.resolveHomeUrl\([\s\S]*?loadLocalPage\(/,
    );
  });

  it("接管等待新文档开始加载期间，旧页迟到 appReady 与迟到 did-finish-load（6s 兜底）均被隔离，冷启动与普通刷新照常放行（各 8/8）", async () => {
    vi.useFakeTimers();
    const READY_FALLBACK_MS = 6_000;

    for (const staleKind of ["appReady", "didFinishLoad", "strayNavDuringCookie"] as const) {
      for (let round = 0; round < 8; round += 1) {
        let currentUrl = `http://127.0.0.1:8787/#old-${round}`;
        let splashVisible = false;
        let fullReloads = 0;
        let readyFallback: NodeJS.Timeout | undefined;
        const delivered: JoinRequest[] = [];

        const nav = new LocalPageNavigator();
        const prompts = new PagePrompts({ hasWindow: () => true, send: () => true });
        const delivery = new JoinRequestDelivery<JoinRequest>((req) => {
          delivered.push(req);
          return true;
        });

        const emitAppReady = () => {
          if (!nav.markPageReady()) return;
          clearTimeout(readyFallback);
          readyFallback = undefined;
          splashVisible = false;
          prompts.ready();
          delivery.setPageReady(true);
        };
        const emitDidStartNavigation = () => {
          clearTimeout(readyFallback);
          readyFallback = undefined;
          nav.markNavigationStarted();
          prompts.reset();
          delivery.resetPage();
        };
        const emitDidNavigate = () => {
          clearTimeout(readyFallback);
          readyFallback = undefined;
          const loadGen = nav.markNavigationCommitted();
          if (loadGen === undefined) return;
          prompts.reset();
          delivery.resetPage();
        };
        const emitDidFinishLoad = () => {
          clearTimeout(readyFallback);
          readyFallback = undefined;
          const loadGen = nav.loadingGeneration();
          if (loadGen === undefined) return;
          readyFallback = setTimeout(() => {
            readyFallback = undefined;
            if (!nav.markPageReady(loadGen)) return;
            splashVisible = false;
            prompts.ready();
            delivery.setPageReady(true);
          }, READY_FALLBACK_MS);
        };

        // 初始旧页面：先导航开始并提交（did-navigate），再就绪
        nav.markReloadRequired();
        emitDidStartNavigation();
        emitDidNavigate();
        emitDidFinishLoad();
        const oldGen = nav.loadingGeneration();
        expect(oldGen).toBeDefined();
        prompts.listen(true);
        delivery.setListenerReady(true);
        emitAppReady();
        expect(nav.loadPhase()).toBe("ready");

        // 同址接管触发 showSplash() → 进入 awaiting-load
        splashVisible = true;
        clearTimeout(readyFallback);
        readyFallback = undefined;
        nav.markReloadRequired();
        prompts.reset();
        delivery.resetPage();
        expect(nav.loadPhase()).toBe("awaiting-load");

        let finishCookie!: () => void;
        const homeTask = nav.loadHome(
          () =>
            new Promise<boolean>((resolve) => {
              finishCookie = () => resolve(true);
            }),
          (_cookieReady, forceReload, isCurrent) => {
            void navigateLocalPage(webContents, "http://127.0.0.1:8787/", forceReload, isCurrent);
          },
        );

        // 在 Cookie 尚未写完、新文档未开始导航前，旧页发射迟到信号
        if (staleKind === "appReady") {
          emitAppReady();
        } else if (staleKind === "didFinishLoad") {
          emitDidFinishLoad();
          vi.advanceTimersByTime(READY_FALLBACK_MS + 100);
        } else {
          // 即使 Cookie 写入期间旧页触发滞后 did-start-navigation / did-navigate，也不得提前进入 loading 或放行就绪
          emitDidStartNavigation();
          emitDidNavigate();
          emitDidFinishLoad();
          emitAppReady();
          vi.advanceTimersByTime(READY_FALLBACK_MS + 100);
        }
        // 接管前捕获的旧代次回调也必须被拒
        expect(nav.markPageReady(oldGen)).toBe(false);
        expect(nav.requiresFullReload()).toBe(true);
        expect(nav.loadPhase()).toBe("awaiting-load");
        expect(splashVisible).toBe(true);

        const webContents = {
          isDestroyed: () => false,
          getURL: () => currentUrl,
          loadURL: async (url: string) => {
            const sameDoc = isSameDocumentNavigation(currentUrl, url);
            currentUrl = url;
            if (!sameDoc) {
              fullReloads += 1;
              emitDidStartNavigation();
              emitDidNavigate();
            }
          },
          reload: () => {
            fullReloads += 1;
            emitDidStartNavigation();
            queueMicrotask(() => {
              emitDidNavigate();
              emitDidFinishLoad();
              prompts.listen(true);
              delivery.setListenerReady(true);
              // 偶数组用新页 appReady，奇数组用老网页 6s did-finish-load 兜底
              if (round % 2 === 0) emitAppReady();
            });
          },
        };

        const targetUrl = `http://127.0.0.1:8787/#new-${round}`;
        const targetTask = nav.loadTarget((forceReload, isCurrent) =>
          navigateLocalPage(webContents, targetUrl, forceReload, isCurrent),
        );

        finishCookie();
        await Promise.all([homeTask, targetTask]);
        await Promise.resolve();
        if (round % 2 === 1) vi.advanceTimersByTime(READY_FALLBACK_MS);

        expect(currentUrl).toBe(targetUrl);
        expect(fullReloads).toBe(1);
        expect(splashVisible).toBe(false);
        expect(nav.requiresFullReload()).toBe(false);
        expect(nav.loadPhase()).toBe("ready");

        // 新页就绪后后续 Agent 邀请立即送达，绝不挂起
        const followUp: JoinRequest = {
          kind: "agent",
          server: "http://10.0.0.9:8787",
          roomId: `after-${staleKind}-${round}`,
          name: "rd-claude",
          token: `hvs_after_${round}_1234`,
        };
        delivery.request(followUp);
        expect(delivered).toEqual([followUp]);
      }
    }

    // 冷启动首载与普通 Cmd+R 刷新：现代 appReady 与老网页 6s 兜底均正常收起加载层、不卡死
    for (const mode of ["cold-modern", "cold-legacy", "normal-reload"] as const) {
      const nav = new LocalPageNavigator();
      let splashVisible = mode !== "normal-reload";
      if (mode !== "normal-reload") nav.markReloadRequired();
      nav.markNavigationStarted();
      expect(nav.loadPhase()).toBe("awaiting-commit");
      expect(nav.canAcceptPageSignals()).toBe(false);
      const gen = nav.markNavigationCommitted();
      expect(gen).toBeDefined();
      expect(nav.loadPhase()).toBe("loading");
      expect(nav.canAcceptPageSignals()).toBe(true);
      const fallbackGen = nav.loadingGeneration();
      expect(fallbackGen).toBe(gen);
      const readyFallback = setTimeout(() => {
        if (!nav.markPageReady(fallbackGen)) return;
        splashVisible = false;
      }, READY_FALLBACK_MS);
      if (mode === "cold-legacy") {
        vi.advanceTimersByTime(READY_FALLBACK_MS);
      } else {
        expect(nav.markPageReady()).toBe(true);
        clearTimeout(readyFallback);
        splashVisible = false;
      }
      expect(splashVisible).toBe(false);
      expect(nav.loadPhase()).toBe("ready");
      expect(nav.requiresFullReload()).toBe(false);
    }
  });

  it("新主帧导航已开始但尚未 did-navigate 提交前，旧页监听登记、appReady 与迟到 did-finish-load 6s 兜底全部被隔离（各 8/8）", () => {
    vi.useFakeTimers();
    const READY_FALLBACK_MS = 6_000;

    for (const staleKind of ["appReady", "didFinishLoad"] as const) {
      for (let round = 0; round < 8; round += 1) {
        let activeDoc: "old" | "new" = "old";
        const oldDocJoins: JoinRequest[] = [];
        const newDocJoins: JoinRequest[] = [];
        const oldDocPrompts: PagePrompt[] = [];
        const newDocPrompts: PagePrompt[] = [];
        let readyFallback: NodeJS.Timeout | undefined;
        let splashVisible = true;

        const nav = new LocalPageNavigator();
        const prompts = new PagePrompts({
          hasWindow: () => true,
          send: (prompt) => {
            if (activeDoc === "old") oldDocPrompts.push(prompt);
            else newDocPrompts.push(prompt);
            return true;
          },
        });
        const delivery = new JoinRequestDelivery<JoinRequest>((req) => {
          if (activeDoc === "old") oldDocJoins.push(req);
          else newDocJoins.push(req);
          return true;
        });

        const sendPromptListen = (on: boolean) => {
          if (!nav.canAcceptPageSignals()) return;
          prompts.listen(on);
        };
        const sendJoinListen = (on: boolean) => {
          if (!nav.canAcceptPageSignals()) return;
          delivery.setListenerReady(on);
        };
        const sendAppReady = () => {
          if (!nav.markPageReady()) return;
          clearTimeout(readyFallback);
          readyFallback = undefined;
          splashVisible = false;
          prompts.ready();
          delivery.setPageReady(true);
        };
        const emitDidFinishLoad = () => {
          clearTimeout(readyFallback);
          readyFallback = undefined;
          const loadGen = nav.loadingGeneration();
          if (loadGen === undefined) return;
          readyFallback = setTimeout(() => {
            readyFallback = undefined;
            if (!nav.markPageReady(loadGen)) return;
            splashVisible = false;
            prompts.ready();
            delivery.setPageReady(true);
          }, READY_FALLBACK_MS);
        };

        // 1) 主帧新导航开始（did-start-navigation），此时新文档尚未提交，旧文档仍存活
        nav.markReloadRequired();
        nav.markNavigationStarted();
        prompts.reset();
        delivery.resetPage();
        expect(nav.loadPhase()).toBe("awaiting-commit");
        expect(nav.canAcceptPageSignals()).toBe(false);

        // 2) 排队一条普通邀请与一条 Agent 邀请
        const joinOffer = prompts.ask(
          { kind: "join", url: `http://10.0.0.2:8787/#pre-commit-${round}` },
          { scope: "invite" },
        );
        const agentInvite: JoinRequest = {
          kind: "agent",
          server: "http://10.0.0.3:8787",
          roomId: `agent-pre-commit-${round}`,
          name: "bot-new",
          token: `hvs_pre_${round}_1234`,
        };
        delivery.request(agentInvite);

        // 3) 提交前旧文档发来 promptListen / joinRequestListen + 首次 appReady 或迟到 did-finish-load 6s 兜底
        sendPromptListen(true);
        sendJoinListen(true);
        if (staleKind === "appReady") {
          sendAppReady();
        } else {
          emitDidFinishLoad();
          vi.advanceTimersByTime(READY_FALLBACK_MS + 100);
        }

        // 旧文档绝不能消费任何邀请，加载层仍保持等待
        expect(oldDocPrompts).toEqual([]);
        expect(oldDocJoins).toEqual([]);
        expect(delivery.hasPending()).toBe(true);
        expect(nav.loadPhase()).toBe("awaiting-commit");
        expect(splashVisible).toBe(true);

        // 4) 新文档真正提交（did-navigate）后，监听与就绪正常放行并把邀请完整交给新文档
        activeDoc = "new";
        const commitGen = nav.markNavigationCommitted();
        expect(commitGen).toBeDefined();
        expect(nav.loadPhase()).toBe("loading");
        prompts.reset();
        delivery.resetPage();

        sendPromptListen(true);
        sendJoinListen(true);
        emitDidFinishLoad();
        if (round % 2 === 0) sendAppReady();
        else vi.advanceTimersByTime(READY_FALLBACK_MS);

        expect(oldDocPrompts).toEqual([]);
        expect(oldDocJoins).toEqual([]);
        expect(newDocPrompts).toHaveLength(1);
        expect(newDocJoins).toEqual([agentInvite]);
        expect(splashVisible).toBe(false);
        expect(nav.loadPhase()).toBe("ready");
        prompts.answer({ id: newDocPrompts[0]!.id, result: "started" });
        void joinOffer;
      }
    }
  });

  it("末次切房双次取消进可恢复错误态且重试落 #new2；首载 ERR_CONNECTION_REFUSED 自动重试成功后正常收起错误层（各 8/8）", async () => {
    // 场景 A：#new1→#new2 双次取消 → 不重载 #new1，立刻进入 failSplash 错误态，点「重试」落最新 #new2（8/8）
    for (let round = 0; round < 8; round += 1) {
      let currentUrl = `http://127.0.0.1:8787/#new1-${round}`;
      const room2 = `http://127.0.0.1:8787/#new2-${round}`;
      const reloadedUrls: string[] = [];
      let splashRemoved = false;
      const splash = new SplashController({
        lang: "zh",
        render: () => undefined,
        done: () => {
          splashRemoved = true;
        },
        timers: {
          setTimeout: (fn) => setTimeout(fn, 1),
          clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
        },
      });
      const nav = new LocalPageNavigator();
      nav.markReloadRequired();
      nav.rememberTargetUrl(room2);

      let failCalls = 0;
      let shouldFailRoom2 = true;
      const webContents = {
        isDestroyed: () => false,
        getURL: () => currentUrl,
        loadURL: async (url: string) => {
          if (url === room2 && shouldFailRoom2) throw new Error("ERR_ABORTED (-3)");
          currentUrl = url;
        },
        reload: () => {
          reloadedUrls.push(currentUrl);
          nav.markNavigationStarted();
          nav.markNavigationCommitted();
        },
      };

      const ok1 = await navigateLocalPage(webContents, room2, true, () => true, {
        onAttemptChange: (active, retryAhead) => nav.setAttemptState(active, retryAhead),
        onFailure: (reason) => {
          failCalls += 1;
          splash.fail(reason, "/tmp/server.log");
          nav.markReloadRequired();
        },
      });
      expect(ok1).toBe(false);
      expect(reloadedUrls).toEqual([]);
      expect(failCalls).toBe(1);
      expect(splash.isFailed).toBe(true);

      // 点「重试」：boot() → openHive() 按 resolveHomeUrl 恢复最新目标 #new2，绝不回到 #new1 或首页
      shouldFailRoom2 = false;
      splash.restart("starting");
      const retryUrl = nav.resolveHomeUrl("http://127.0.0.1:8787");
      expect(retryUrl).toBe(room2);
      const ok2 = await navigateLocalPage(webContents, retryUrl, true, () => true);
      expect(ok2).toBe(true);
      expect(currentUrl).toBe(room2);
      expect(reloadedUrls).toEqual([room2]);
      expect(nav.markPageReady()).toBe(true);
      splash.ready();
      await new Promise((r) => setTimeout(r, 10));
      expect(splash.isFailed).toBe(false);
      expect(splash.isFinished).toBe(true);
      expect(splashRemoved).toBe(true);
      // 成功后清空记忆目标，下次首页加载不再复用旧房间
      expect(nav.resolveHomeUrl("http://127.0.0.1:8787")).toBe("http://127.0.0.1:8787");
    }

    // 场景 B：首载 ERR_CONNECTION_REFUSED 后自动重试成功 → 错误层彻底清除、splash 正常退场且邀请不丢（各 8/8）
    for (const mode of ["deferred-fail-load", "pre-failed-splash"] as const) {
      for (let round = 0; round < 8; round += 1) {
        let currentUrl = "";
        const homeUrl = "http://127.0.0.1:8787/";
        let splashRemoved = false;
        const splash = new SplashController({
          lang: "zh",
          render: () => undefined,
          done: () => {
            splashRemoved = true;
          },
          timers: {
            setTimeout: (fn) => setTimeout(fn, 1),
            clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
          },
        });
        const nav = new LocalPageNavigator();
        const delivered: JoinRequest[] = [];
        const sentPrompts: PagePrompt[] = [];
        const prompts = new PagePrompts({
          hasWindow: () => true,
          send: (p) => {
            sentPrompts.push(p);
            return true;
          },
        });
        const delivery = new JoinRequestDelivery<JoinRequest>((req) => {
          delivered.push(req);
          return true;
        });

        const recoverSplash = () => {
          if (!splash.isFailed) return;
          splash.restart("loading");
          prompts.reset();
        };

        nav.markReloadRequired();
        const invite: JoinRequest = {
          kind: "agent",
          server: "http://10.0.0.8:8787",
          roomId: `retry-ok-${mode}-${round}`,
          name: "bot-retry",
          token: `hvs_retry_${round}_1234`,
        };
        delivery.request(invite);
        const queuedJoin = prompts.ask(
          { kind: "join", url: `http://10.0.0.9:8787/#r-${round}` },
          { scope: "invite" },
        );

        let attempts = 0;
        const ok = await navigateLocalPage(
          {
            isDestroyed: () => false,
            getURL: () => currentUrl,
            loadURL: async (url) => {
              attempts += 1;
              nav.markNavigationStarted();
              if (attempts === 1) {
                const reason = "ERR_CONNECTION_REFUSED (-102)";
                if (mode === "deferred-fail-load") {
                  if (!nav.deferFailureIfRetrying(reason)) {
                    splash.fail(reason, "/tmp/server.log");
                    prompts.fail();
                  }
                } else {
                  // 模拟极端情况：首轮 did-fail-load 已把 splash 置为失败态
                  splash.fail(reason, "/tmp/server.log");
                  prompts.fail();
                }
                throw new Error(reason);
              }
              currentUrl = url;
              nav.markNavigationCommitted();
              recoverSplash();
              prompts.reset();
              delivery.resetPage();
            },
            reload: () => undefined,
          },
          homeUrl,
          true,
          () => true,
          {
            onAttemptChange: (active, retryAhead) => nav.setAttemptState(active, retryAhead),
            onRetry: () => recoverSplash(),
          },
        );

        expect(ok).toBe(true);
        expect(attempts).toBe(2);
        expect(splash.isFailed).toBe(false);

        // 新页就绪
        prompts.listen(true);
        delivery.setListenerReady(true);
        expect(nav.markPageReady()).toBe(true);
        splash.ready();
        prompts.ready();
        delivery.setPageReady(true);
        await new Promise((r) => setTimeout(r, 10));

        expect(splash.isFailed).toBe(false);
        expect(splash.isFinished).toBe(true);
        expect(splashRemoved).toBe(true);
        expect(delivered).toEqual([invite]);
        if (mode === "deferred-fail-load") {
          expect(sentPrompts).toHaveLength(1);
          prompts.answer({ id: sentPrompts[0]!.id, result: "started" });
          expect(await queuedJoin).toEqual({ handled: true, result: "started" });
        } else {
          expect(await queuedJoin).toEqual({ handled: false });
        }
      }
    }
  });

  it("接管连续切房 #new1→#new2 若最后一次 loadURL 被取消，绝不重载旧房 #new1，而是重试恢复并落地 #new2（8/8 + 边界）", async () => {
    expect(isSameTargetUrl("http://127.0.0.1:8787/#new2", "http://127.0.0.1:8787/#new2")).toBe(
      true,
    );
    expect(isSameTargetUrl("http://127.0.0.1:8787/", "http://127.0.0.1:8787")).toBe(true);
    expect(isSameTargetUrl("http://127.0.0.1:8787/#new1", "http://127.0.0.1:8787/#new2")).toBe(
      false,
    );
    expect(isSameTargetUrl("", "http://127.0.0.1:8787/#new2")).toBe(false);

    // 1) 8/8：#new1 先落 hash，#new2 首次 loadURL 抛 ERR_ABORTED，无第 3 次选择 → 重试落 #new2 并重载 #new2
    for (let round = 0; round < 8; round += 1) {
      let currentUrl = `http://127.0.0.1:8787/#old-${round}`;
      const room1 = `http://127.0.0.1:8787/#new1-${round}`;
      const room2 = `http://127.0.0.1:8787/#new2-${round}`;
      const reloadedUrls: string[] = [];
      let new2Attempts = 0;
      const nav = new LocalPageNavigator();
      nav.markReloadRequired();

      let finishCookie!: () => void;
      const homeTask = nav.loadHome(
        () =>
          new Promise<boolean>((resolve) => {
            finishCookie = () => resolve(true);
          }),
        () => undefined,
      );

      let releaseRoom1Load!: () => void;
      let markRoom1Landed!: () => void;
      const room1Landed = new Promise<void>((resolve) => {
        markRoom1Landed = resolve;
      });
      const webContents = {
        isDestroyed: () => false,
        getURL: () => currentUrl,
        loadURL: async (url: string) => {
          if (url === room1) {
            currentUrl = room1;
            markRoom1Landed();
            await new Promise<void>((resolve) => {
              releaseRoom1Load = resolve;
            });
            return;
          }
          if (url === room2) {
            new2Attempts += 1;
            if (new2Attempts === 1) {
              // 模拟 Electron ERR_ABORTED (-3)：取消导航，页面仍停在 #new1
              throw new Error("ERR_ABORTED (-3)");
            }
            currentUrl = room2;
            return;
          }
          currentUrl = url;
        },
        reload: () => {
          reloadedUrls.push(currentUrl);
          nav.markNavigationStarted();
        },
      };

      const task1 = nav.loadTarget((forceReload, isCurrent) =>
        navigateLocalPage(webContents, room1, forceReload, isCurrent),
      );
      finishCookie();
      await room1Landed;
      // #new1 的 hash 已落地但尚未 reload，此时用户改选 #new2
      expect(currentUrl).toBe(room1);
      const task2 = nav.loadTarget((forceReload, isCurrent) =>
        navigateLocalPage(webContents, room2, forceReload, isCurrent),
      );
      releaseRoom1Load();
      await Promise.all([homeTask, task1, task2]);

      expect(new2Attempts).toBe(2);
      expect(currentUrl).toBe(room2);
      expect(reloadedUrls).toEqual([room2]);
    }

    // 2) 4/4：#new2 首次 loadURL 静默未改 URL（仍停在 #new1），第二次落地 #new2 → 绝不重载 #new1
    for (let round = 0; round < 4; round += 1) {
      let currentUrl = `http://127.0.0.1:8787/#new1-${round}`;
      const room2 = `http://127.0.0.1:8787/#new2-${round}`;
      const reloadedUrls: string[] = [];
      let attempts = 0;
      const ok = await navigateLocalPage(
        {
          isDestroyed: () => false,
          getURL: () => currentUrl,
          loadURL: async (url: string) => {
            attempts += 1;
            if (attempts === 2) currentUrl = url;
          },
          reload: () => {
            reloadedUrls.push(currentUrl);
          },
        },
        room2,
        true,
      );
      expect(ok).toBe(true);
      expect(attempts).toBe(2);
      expect(reloadedUrls).toEqual([room2]);
    }

    // 3) 4/4：#new2 两次 loadURL 都失败 → 返回 false，绝不对旧房 #new1 调用 reload()
    for (let round = 0; round < 4; round += 1) {
      const room1 = `http://127.0.0.1:8787/#new1-${round}`;
      const room2 = `http://127.0.0.1:8787/#new2-${round}`;
      const reloadedUrls: string[] = [];
      let attempts = 0;
      const ok = await navigateLocalPage(
        {
          isDestroyed: () => false,
          getURL: () => room1,
          loadURL: async () => {
            attempts += 1;
            throw new Error("ERR_ABORTED (-3)");
          },
          reload: () => {
            reloadedUrls.push(room1);
          },
        },
        room2,
        true,
      );
      expect(ok).toBe(false);
      expect(attempts).toBe(2);
      expect(reloadedUrls).toEqual([]);
    }

    // 4) 4/4：#new2 首次失败期间已被 #new3 取代 → #new2 立即停止不重试，只落地并重载 #new3
    for (let round = 0; round < 4; round += 1) {
      let currentUrl = `http://127.0.0.1:8787/#new1-${round}`;
      const room2 = `http://127.0.0.1:8787/#new2-${round}`;
      const room3 = `http://127.0.0.1:8787/#new3-${round}`;
      const reloadedUrls: string[] = [];
      let room2Attempts = 0;
      let latest = 2;
      let rejectRoom2!: (err: Error) => void;
      const webContents = {
        isDestroyed: () => false,
        getURL: () => currentUrl,
        loadURL: async (url: string) => {
          if (url === room2) {
            room2Attempts += 1;
            return new Promise<void>((_res, rej) => {
              rejectRoom2 = rej;
            });
          }
          currentUrl = url;
        },
        reload: () => {
          reloadedUrls.push(currentUrl);
        },
      };
      const task2 = navigateLocalPage(webContents, room2, true, () => latest === 2);
      latest = 3;
      rejectRoom2(new Error("ERR_ABORTED (-3)"));
      const ok2 = await task2;
      const ok3 = await navigateLocalPage(webContents, room3, true, () => latest === 3);
      expect(ok2).toBe(false);
      expect(room2Attempts).toBe(1);
      expect(ok3).toBe(true);
      expect(reloadedUrls).toEqual([room3]);
    }
  });

  it("双次取消后点重试且本机 Cookie 写入失败走 #local= 备用地址时仍保留目标房间 #new2 与会话参数（8/8）", async () => {
    // 复刻 apps/web/src/access-api.ts:parseLocalHash 验证跨端严格对齐
    const parseLocalHashLikeWeb = (hash: string): { secret?: string; nextHash: string } => {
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
    };

    for (let round = 0; round < 8; round += 1) {
      const secret = `sec+ret_${round}&k=v`;
      const room2 = `http://127.0.0.1:8787/#new2-${round}`;
      let currentUrl = `http://127.0.0.1:8787/#new1-${round}`;
      let shouldFailRoom2 = true;
      const reloadedUrls: string[] = [];
      const nav = new LocalPageNavigator();
      nav.markReloadRequired();
      nav.rememberTargetUrl(room2);

      const webContents = {
        isDestroyed: () => false,
        getURL: () => currentUrl,
        loadURL: async (url: string) => {
          if (url === room2 && shouldFailRoom2) throw new Error("ERR_ABORTED (-3)");
          currentUrl = url;
        },
        reload: () => {
          reloadedUrls.push(currentUrl);
          nav.markNavigationStarted();
          nav.markNavigationCommitted();
        },
      };

      // 1) #new2 连续两次取消进入错误页
      let failed = false;
      const ok1 = await navigateLocalPage(webContents, room2, true, () => true, {
        onAttemptChange: (active, retryAhead) => nav.setAttemptState(active, retryAhead),
        onFailure: () => {
          failed = true;
          nav.markReloadRequired();
        },
      });
      expect(ok1).toBe(false);
      expect(failed).toBe(true);

      // 2) 点「重试」：模拟 syncLocalCookie 失败 → localBrowserUrl 生成 #local= 备用地址 → resolveHomeUrl 合并 #new2
      shouldFailRoom2 = false;
      let loadedFallbackUrl = "";
      await nav.loadHome(
        async () => false,
        (cookieReady, forceReload, isCurrent) => {
          expect(cookieReady).toBe(false);
          expect(forceReload).toBe(true);
          loadedFallbackUrl = nav.resolveHomeUrl(localBrowserUrl("http://127.0.0.1:8787", secret));
          void navigateLocalPage(webContents, loadedFallbackUrl, forceReload, isCurrent);
        },
      );
      await Promise.resolve();
      const parsedUrl = new URL(loadedFallbackUrl);
      const webParsed = parseLocalHashLikeWeb(parsedUrl.hash);
      expect(webParsed.secret).toBe(secret);
      expect(webParsed.nextHash).toBe(`#new2-${round}`);
      expect(reloadedUrls).toEqual([loadedFallbackUrl]);
      expect(nav.markPageReady()).toBe(true);
      // 成功后清空记忆目标，下次带 #local= 的首页加载回到纯首页
      expect(nav.resolveHomeUrl(localBrowserUrl("http://127.0.0.1:8787", secret))).toBe(
        localBrowserUrl("http://127.0.0.1:8787", secret),
      );
    }

    // 带 session 查询、旧 local 参数与换端口（如 Vite 5188）均正确合并，且显式非 #local= hash 不被覆盖
    const nav = new LocalPageNavigator();
    nav.rememberTargetUrl(
      "http://127.0.0.1:8787/#new2?session=00000000-0000-0000-0000-000000000001&local=old",
    );
    const mergedSession = new URL(
      nav.resolveHomeUrl(localBrowserUrl("http://127.0.0.1:5188", "fresh+secret")),
    );
    expect(mergedSession.origin).toBe("http://127.0.0.1:5188");
    expect(parseLocalHashLikeWeb(mergedSession.hash)).toEqual({
      secret: "fresh+secret",
      nextHash: "#new2?session=00000000-0000-0000-0000-000000000001",
    });
    expect(nav.resolveHomeUrl("http://127.0.0.1:8787/#explicit")).toBe(
      "http://127.0.0.1:8787/#explicit",
    );
    expect(nav.resolveHomeUrl("http://127.0.0.1:8787/#explicit?local=abc")).toBe(
      "http://127.0.0.1:8787/#explicit?local=abc",
    );
  });
});
