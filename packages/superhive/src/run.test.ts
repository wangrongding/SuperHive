import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CliVersionGate } from "./cli-version-gate.js";
import { AgentNonRetryableError } from "./responder.js";
import { versionGateLaunch, watchSupervisor } from "./run.js";

describe("versionGateLaunch", () => {
  it("leaves out empty args and env for a CLI on PATH", () => {
    expect(versionGateLaunch({ command: "kiro-cli", args: [], env: undefined })).toEqual({
      command: "kiro-cli",
    });
  });

  it("checks the version of the App's ZCode script, not of the node that runs it", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "hive-gate-"));
    try {
      // 模拟 App 里的 zcode.cjs：要带上脚本路径和 App 那份要的变量，才报得出它自己的版本
      const script = path.join(dir, "zcode.cjs");
      await writeFile(
        script,
        'if (process.argv.includes("--version")) console.log(process.env.HIVE_APP_CLI === "1" ? "0.1.0" : "unknown");\n',
      );
      const current = { reply: async () => ({ text: "ok" }), close: async () => undefined };
      const gate = new CliVersionGate(current, {
        provider: "zcode",
        label: "ZCode",
        ...versionGateLaunch({
          command: process.execPath,
          args: [script],
          env: { HIVE_APP_CLI: "1" },
        }),
        cwd: dir,
      });
      const refused = gate.reply({ instructions: "", prompt: "hi" });
      await expect(refused).rejects.toBeInstanceOf(AgentNonRetryableError);
      await expect(refused).rejects.toThrow("ZCode 的版本是 0.1.0");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("watchSupervisor", () => {
  afterEach(() => vi.useRealTimers());

  it("does nothing without a valid supervisor pid", () => {
    expect(watchSupervisor(undefined, () => undefined)).toBeUndefined();
    expect(watchSupervisor("abc", () => undefined)).toBeUndefined();
    expect(watchSupervisor("0", () => undefined)).toBeUndefined();
  });

  it("calls back once when the Hive Server that started the agent is gone", () => {
    vi.useFakeTimers();
    let alive = true;
    const onGone = vi.fn();
    watchSupervisor("4242", onGone, { intervalMs: 100, isAlive: () => alive });

    vi.advanceTimersByTime(300);
    expect(onGone).not.toHaveBeenCalled();
    alive = false;
    vi.advanceTimersByTime(100);
    vi.advanceTimersByTime(500);
    expect(onGone).toHaveBeenCalledTimes(1);
  });

  it("treats EPERM as alive", () => {
    vi.useFakeTimers();
    const onGone = vi.fn();
    const kill = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("not permitted"), { code: "EPERM" });
    });
    watchSupervisor("4242", onGone, { intervalMs: 100 });
    vi.advanceTimersByTime(300);
    expect(onGone).not.toHaveBeenCalled();
    kill.mockRestore();
  });

  it("waits for a successor Hive Server instead of exiting at once", async () => {
    vi.useFakeTimers();
    let clock = 0;
    const alive = new Set([4242]);
    let successor: number | undefined;
    const onGone = vi.fn();
    watchSupervisor("4242", onGone, {
      intervalMs: 100,
      isAlive: (pid) => alive.has(pid),
      graceMs: 1_000,
      now: () => clock,
      findSuccessor: async () => successor,
    });
    alive.delete(4242);
    clock = 100;
    await vi.advanceTimersByTimeAsync(100);
    expect(onGone).not.toHaveBeenCalled();
    // 新 Server 起来了：改为看护它
    successor = 5151;
    alive.add(5151);
    clock = 300;
    await vi.advanceTimersByTimeAsync(200);
    clock = 5_000;
    await vi.advanceTimersByTimeAsync(500);
    expect(onGone).not.toHaveBeenCalled();
    // 新 Server 也走了，且宽限期内没有再出现接管者：退出
    alive.delete(5151);
    successor = undefined;
    await vi.advanceTimersByTimeAsync(100);
    clock = 7_000;
    await vi.advanceTimersByTimeAsync(100);
    expect(onGone).toHaveBeenCalledTimes(1);
  });
});
