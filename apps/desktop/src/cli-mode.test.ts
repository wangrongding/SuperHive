import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { cliUserDataName, forwardCliReopen } from "./cli-mode.js";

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

describe("forwardCliReopen", () => {
  const bundle = "/Applications/Hive Test.app";
  const executable = bundle + "/Contents/MacOS/SuperHive";

  // 用独立事件源模拟无窗口的 CLI；测试不能真的打开用户安装的桌面端。
  function fixture(platform: NodeJS.Platform, packaged: boolean, exe = executable) {
    const app = Object.assign(new EventEmitter(), {
      isPackaged: packaged,
      isReady: (): boolean => true,
    });
    const run =
      vi.fn<(_command: string, _args: string[], _done: (error: Error | null) => void) => void>();
    forwardCliReopen(app, platform, exe, run);
    return { app, run };
  }

  it("CLI 自己启动和获得焦点都不打开窗口；重新打开时只传当前应用路径", () => {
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
      expect.any(Function),
    );
  });

  it("合并尚未完成的打开请求，失败和成功后都可以再次打开", () => {
    const { app, run } = fixture("darwin", true);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      app.emit("activate");
      app.emit("activate");
      expect(run).toHaveBeenCalledTimes(1);
      run.mock.calls[0]![2](new Error("open failed"));
      expect(log).toHaveBeenCalledTimes(1);
      app.emit("activate");
      run.mock.calls[1]![2](null);
      app.emit("activate");
      expect(run).toHaveBeenCalledTimes(3);
    } finally {
      log.mockRestore();
    }
  });

  it("开发版、非 Mac 和找不到应用包的 CLI 都不接管打开请求", () => {
    for (const { app, run } of [
      fixture("darwin", false),
      fixture("darwin", true, "/usr/local/bin/node"),
      fixture("linux", true),
      fixture("win32", true),
    ]) {
      app.emit("activate");
      expect(run).not.toHaveBeenCalled();
    }
  });
});
