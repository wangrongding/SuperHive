import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CLI_REOPEN_TIMEOUT_MS,
  cliReopenEnv,
  cliUserDataName,
  forwardCliReopen,
  sanitizeCliDeepLink,
  type CliReopenRunner,
} from "./cli-mode.js";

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

  it("拒绝非法协议、可疑参数、选项注入、控制字符和超长链接", () => {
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
      null,
      undefined,
      123,
    ]) {
      expect(sanitizeCliDeepLink(bad)).toBeUndefined();
    }
  });
});

describe("cliReopenEnv", () => {
  it("清掉 CLI、Agent 令牌和受管档位变量，保留系统与桌面端隔离变量", () => {
    const input: NodeJS.ProcessEnv = {
      HOME: "/Users/test",
      PATH: "/usr/bin:/bin",
      SUPERHIVE_DESKTOP_DATA_DIR: "/tmp/isolated-hive",
      SUPERHIVE_DESKTOP_PORT: "18787",
      ELECTRON_RUN_AS_NODE: "1",
      HIVE_AGENT_TOKEN: "secret-agent-token",
      HIVE_AGENT_LAUNCH_ID: "launch-1",
      HIVE_SUPERVISOR_PID: "4242",
      HIVE_LOCAL_AGENT_CLI:
        '["/Applications/SuperHive.app/Contents/MacOS/SuperHive","--superhive-cli"]',
      HIVE_CLAUDE_PROFILE: "custom-profile",
      HIVE_REMOTE_JOINS_DIR: "/tmp/remote-joins",
      HIVE_SHUTDOWN_TOKEN: "secret-shutdown",
      HIVE_DATABASE: "/tmp/hive.sqlite",
      ANTHROPIC_API_KEY: "sk-ant-profile",
      ANTHROPIC_AUTH_TOKEN: "tok-ant-profile",
      ANTHROPIC_BASE_URL: "https://proxy.example.com",
      CLAUDE_CONFIG_DIR: "/tmp/claude-profile",
      GEMINI_API_KEY: "gem-profile",
      GOOGLE_GEMINI_BASE_URL: "https://gem.example.com",
    };
    const cleaned = cliReopenEnv(input);
    expect(cleaned).toEqual({
      HOME: "/Users/test",
      PATH: "/usr/bin:/bin",
      SUPERHIVE_DESKTOP_DATA_DIR: "/tmp/isolated-hive",
      SUPERHIVE_DESKTOP_PORT: "18787",
    });
    // 不修改原始环境对象
    expect(input.HIVE_AGENT_TOKEN).toBe("secret-agent-token");
  });

  it("非受管 CLI 仍清理 Hive/Electron 内部变量，不误删用户自带环境", () => {
    const cleaned = cliReopenEnv({
      HOME: "/Users/test",
      HIVE_LOCAL_AGENT_CLI: "[]",
      HIVE_AGENT_TOKEN: "tok",
      ANTHROPIC_API_KEY: "user-own-key",
    });
    expect(cleaned).toEqual({
      HOME: "/Users/test",
      ANTHROPIC_API_KEY: "user-own-key",
    });
  });
});

describe("forwardCliReopen", () => {
  const bundle = "/Applications/Hive Test.app";
  const executable = bundle + "/Contents/MacOS/SuperHive";
  const joinUrl = "superhive://join?url=http%3A%2F%2F10.0.0.2%3A8787%2F%23kx001%3Finvite%3Dhvi_abc";
  const agentJoinUrl =
    "superhive://agent-join?server=http%3A%2F%2F10.0.0.2%3A8787&room=kx001&name=caibao-claude&token=hvs_secret_token_999";

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // 用独立事件源模拟无窗口的 CLI；测试不能真的打开用户安装的桌面端。
  function fixture(
    platform: NodeJS.Platform,
    packaged: boolean,
    exe = executable,
    extra: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
  ) {
    const app = Object.assign(new EventEmitter(), {
      isPackaged: packaged,
      isReady: (): boolean => true,
    });
    const run = vi.fn<CliReopenRunner>();
    forwardCliReopen(app, platform, exe, {
      run,
      ...(extra.timeoutMs !== undefined ? { timeoutMs: extra.timeoutMs } : {}),
      env: () =>
        extra.env ?? {
          HOME: "/Users/test",
          HIVE_AGENT_TOKEN: "secret-tok",
          HIVE_SUPERVISOR_PID: "1234",
          SUPERHIVE_DESKTOP_DATA_DIR: "/tmp/hive-iso",
        },
    });
    return { app, run };
  }

  function emitOpenUrl(app: EventEmitter, url: string) {
    const event = { preventDefault: vi.fn() };
    app.emit("open-url", event, url);
    return event;
  }

  it("CLI 自己启动和获得焦点都不打开窗口；重新打开时只传当前应用路径和清理后的环境", () => {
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
        env: { HOME: "/Users/test", SUPERHIVE_DESKTOP_DATA_DIR: "/tmp/hive-iso" },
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

  it("就绪前后收到合法 open-url 深链接均经 --args 安全转交，非法链接被拦截", () => {
    const { app, run } = fixture("darwin", true);
    // ready 之前就到达的 open-url（will-finish-launching 阶段）也必须转交
    app.isReady = () => false;
    const preEvent = emitOpenUrl(app, `  ${joinUrl.replace("superhive:", "SUPERHIVE:")}  `);
    expect(preEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledExactlyOnceWith(
      "/usr/bin/open",
      ["-n", bundle, "--args", joinUrl],
      expect.objectContaining({ timeoutMs: CLI_REOPEN_TIMEOUT_MS }),
      expect.any(Function),
    );
    run.mock.calls[0]![3](null);

    // 非法 URL：同样 preventDefault，但绝不调用 /usr/bin/open
    app.isReady = () => true;
    for (const bad of [
      "file:///etc/passwd",
      "superhive://evil?x=1",
      "--superhive-cli",
      `${joinUrl}\n--evil`,
    ]) {
      const ev = emitOpenUrl(app, bad);
      expect(ev.preventDefault).toHaveBeenCalledTimes(1);
    }
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("activate 进行中到达的 open-url 排队转交，open-url 进行中的冗余 activate 合并，并支持队列去重与上限", () => {
    const { app, run } = fixture("darwin", true);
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
    expect(run.mock.calls[1]![1]).toEqual(["-n", bundle, "--args", joinUrl]);

    // 深链接转交期间又来 activate 或相同 URL → 合并，不重复拉起
    app.emit("activate");
    emitOpenUrl(app, joinUrl);
    expect(run).toHaveBeenCalledTimes(2);

    // 第一条深链接结束 → 转交第二条深链接
    run.mock.calls[1]![3](null);
    expect(run).toHaveBeenCalledTimes(3);
    expect(run.mock.calls[2]![1]).toEqual(["-n", bundle, "--args", agentJoinUrl]);

    // 完成后再次点击同一深链接仍可转交
    run.mock.calls[2]![3](null);
    emitOpenUrl(app, joinUrl);
    expect(run).toHaveBeenCalledTimes(4);
    expect(run.mock.calls[3]![1]).toEqual(["-n", bundle, "--args", joinUrl]);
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

  it("深链接转交失败时脱敏日志，不泄露 token 或邀请参数", () => {
    const { app, run } = fixture("darwin", true);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    emitOpenUrl(app, agentJoinUrl);
    run.mock.calls[0]![3](
      new Error(
        `Command failed: /usr/bin/open -n ${bundle} --args ${agentJoinUrl}\nLSOpenURLs failed`,
      ),
    );
    expect(log).toHaveBeenCalledTimes(1);
    const logged = String(log.mock.calls[0]![1]);
    expect(logged).toContain("LSOpenURLs failed");
    expect(logged).toContain("<superhive-url>");
    expect(logged).not.toContain("hvs_secret_token_999");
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
