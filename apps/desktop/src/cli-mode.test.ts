import { EventEmitter } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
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
  JoinRequestDelivery,
  LocalPageNavigator,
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

  it("activate 进行中到达的 open-url 排队转交，open-url 进行中的冗余 activate 合并，并支持队列去重与上限", () => {
    const { app, run, handoffDir } = fixture("darwin", true);
    app.emit("activate");
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]![1]).toEqual(["-n", bundle]);

    // activate 还没结束时来了两次相同深链接和一次不同深链接：不丢且去重
    emitOpenUrl(app, joinUrl);
    emitOpenUrl(app, joinUrl);
    emitOpenUrl(app, agentJoinUrl);
    expect(run).toHaveBeenCalledTimes(1);

    // activate 结束 → 立刻按序转交第一条深链接
    run.mock.calls[0]![3](null);
    expect(run).toHaveBeenCalledTimes(2);
    expect(resolveArgvDeepLink(run.mock.calls[1]![1], handoffDir!)).toBe(joinUrl);

    // 深链接转交期间又来 activate 或相同 URL → 合并，不重复拉起
    app.emit("activate");
    emitOpenUrl(app, joinUrl);
    expect(run).toHaveBeenCalledTimes(2);

    // 第一条深链接结束 → 转交第二条深链接
    run.mock.calls[1]![3](null);
    expect(run).toHaveBeenCalledTimes(3);
    expect(resolveArgvDeepLink(run.mock.calls[2]![1], handoffDir!)).toBe(agentJoinUrl);

    // 完成后再次点击同一深链接仍可转交
    run.mock.calls[2]![3](null);
    emitOpenUrl(app, joinUrl);
    expect(run).toHaveBeenCalledTimes(4);
    expect(resolveArgvDeepLink(run.mock.calls[3]![1], handoffDir!)).toBe(joinUrl);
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
  });
});
