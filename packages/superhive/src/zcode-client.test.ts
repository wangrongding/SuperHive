import { describe, expect, it, vi } from "vitest";
import type { CommandRunner } from "./command-runner.js";
import { AgentCancelledError, AgentSessionInvalidError, AgentUpstreamError } from "./responder.js";
import { parseZCodeOutput, ZCodeResponder, zcodeErrorReason, zcodeMode } from "./zcode-client.js";

const okOutput = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    sessionId: "sess_abc",
    turnId: "turn_1",
    response: "在线",
    usage: {
      modelRequestCount: 1,
      inputTokens: 1000,
      outputTokens: 2,
      cacheReadTokens: 300,
      cacheWriteTokens: 0,
    },
    projection: { contextUsed: 1002, contextWindow: 200000 },
    ...extra,
  });

describe("ZCodeResponder", () => {
  it("starts a new session with the rules and maps access to --mode", async () => {
    const runner = vi.fn<CommandRunner>(async () => ({ stdout: okOutput(), stderr: "" }));
    const onSession = vi.fn();
    const onUsage = vi.fn();
    const responder = new ZCodeResponder({
      command: "zcode",
      cwd: "/workspace",
      access: "read-only",
      runner,
    });

    const reply = await responder.reply({
      instructions: "Hive rules",
      prompt: "Shared context",
      onSession,
      onUsage,
    });

    expect(reply.text).toBe("在线");
    expect(reply.threadId).toBe("sess_abc");
    expect(onSession).toHaveBeenCalledWith("sess_abc");
    expect(onUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        inputTokens: 700,
        cacheReadTokens: 300,
        outputTokens: 2,
        requests: 1,
        contextWindow: 200000,
      }),
    );
    expect(runner).toHaveBeenCalledWith(
      "zcode",
      [
        "-p",
        "Hive rules\n\n---\n\nShared context",
        "--json",
        "--mode",
        "plan",
        "--cwd",
        "/workspace",
        "--disallowed-tools",
        "ExitPlanMode",
      ],
      { cwd: "/workspace", env: { ZCODE_MODEL_TELEMETRY_ENABLED: "0" } },
    );
  });

  it("tells the member list once that Hive tools are not connected", async () => {
    const runner = vi.fn<CommandRunner>(async () => ({ stdout: okOutput(), stderr: "" }));
    const onHiveTools = vi.fn();
    const responder = new ZCodeResponder({ command: "zcode", cwd: "/w", access: "full", runner });

    await responder.reply({ instructions: "r", prompt: "p", onHiveTools });
    await responder.reply({ instructions: "r", prompt: "p", threadId: "sess_abc", onHiveTools });
    expect(onHiveTools).toHaveBeenCalledTimes(1);
    expect(onHiveTools).toHaveBeenCalledWith("unavailable", expect.stringContaining("Hive 工具"));
  });

  it("resumes an existing session without repeating the rules", async () => {
    const runner = vi.fn<CommandRunner>(async () => ({ stdout: okOutput(), stderr: "" }));
    const responder = new ZCodeResponder({ command: "zcode", cwd: "/w", access: "full", runner });

    await responder.reply({ instructions: "rules", prompt: "next", threadId: "sess_abc" });

    const args = runner.mock.calls[0]?.[1] ?? [];
    expect(args[1]).toBe("next");
    expect(args).toEqual(expect.arrayContaining(["--resume", "sess_abc", "--mode", "yolo"]));
  });

  it("puts the app's script before ZCode's own arguments when run with the bundled node", async () => {
    const runner = vi.fn<CommandRunner>(async () => ({ stdout: okOutput(), stderr: "" }));
    const responder = new ZCodeResponder({
      command: "/App/node",
      commandArgs: ["/App/zcode.cjs"],
      cwd: "/w",
      access: "full",
      runner,
    });

    await responder.reply({ instructions: "rules", prompt: "hi" });

    expect(runner.mock.calls[0]?.[0]).toBe("/App/node");
    expect(runner.mock.calls[0]?.[1]?.slice(0, 2)).toEqual(["/App/zcode.cjs", "-p"]);
  });

  it("passes the app's variables (ZCode.app's Electron as node) and keeps telemetry off", async () => {
    const runner = vi.fn<CommandRunner>(async () => ({ stdout: okOutput(), stderr: "" }));
    const responder = new ZCodeResponder({
      command: "/ZCode.app/Contents/MacOS/ZCode",
      commandArgs: ["/ZCode.app/zcode.cjs"],
      commandEnv: {
        ELECTRON_RUN_AS_NODE: "1",
        ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: "/ZCode.app/zcode-builtin.json",
        ZCODE_MODEL_TELEMETRY_ENABLED: "1",
      },
      cwd: "/w",
      access: "full",
      runner,
    });

    await responder.reply({ instructions: "rules", prompt: "hi" });

    expect(runner.mock.calls[0]?.[2]?.env).toEqual({
      ELECTRON_RUN_AS_NODE: "1",
      ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: "/ZCode.app/zcode-builtin.json",
      ZCODE_MODEL_TELEMETRY_ENABLED: "0",
    });
  });

  it("re-sends the rules when asked to refresh", async () => {
    const runner = vi.fn<CommandRunner>(async () => ({ stdout: okOutput(), stderr: "" }));
    const responder = new ZCodeResponder({
      command: "zcode",
      cwd: "/w",
      access: "workspace",
      runner,
    });

    await responder.reply({
      instructions: "rules",
      prompt: "next",
      threadId: "sess_abc",
      refreshInstructions: true,
    });

    expect(runner.mock.calls[0]?.[1]?.[1]).toBe("rules\n\n---\n\nnext");
  });

  it("tolerates log lines before the JSON", async () => {
    const runner = vi.fn<CommandRunner>(async () => ({
      stdout: `ZCode Built-in updated revision=52 source=CDN\n${okOutput()}`,
      stderr: "",
    }));
    const responder = new ZCodeResponder({ command: "zcode", cwd: "/w", access: "full", runner });

    await expect(responder.reply({ instructions: "r", prompt: "p" })).resolves.toMatchObject({
      text: "在线",
    });
  });

  it("fails clearly when there is no text", async () => {
    const runner = vi.fn<CommandRunner>(async () => ({
      stdout: okOutput({ response: "" }),
      stderr: "",
    }));
    const responder = new ZCodeResponder({ command: "zcode", cwd: "/w", access: "full", runner });

    await expect(responder.reply({ instructions: "r", prompt: "p" })).rejects.toThrow(
      "ZCode 没有返回可发送的文本",
    );
  });

  it("rejects unparsable output", async () => {
    const runner = vi.fn<CommandRunner>(async () => ({ stdout: "not json", stderr: "" }));
    const responder = new ZCodeResponder({ command: "zcode", cwd: "/w", access: "full", runner });

    await expect(responder.reply({ instructions: "r", prompt: "p" })).rejects.toThrow(
      "无法解析的 JSON",
    );
  });

  it("passes cancellation through", async () => {
    const runner = vi.fn<CommandRunner>(async () => {
      throw new AgentCancelledError();
    });
    const responder = new ZCodeResponder({ command: "zcode", cwd: "/w", access: "full", runner });

    await expect(responder.reply({ instructions: "r", prompt: "p" })).rejects.toBeInstanceOf(
      AgentCancelledError,
    );
  });

  it("classifies upstream failures from the CLI message", async () => {
    const runner = vi.fn<CommandRunner>(async () => {
      throw new Error("401 Unauthorized");
    });
    const responder = new ZCodeResponder({ command: "zcode", cwd: "/w", access: "full", runner });

    await expect(responder.reply({ instructions: "r", prompt: "p" })).rejects.toBeInstanceOf(
      AgentUpstreamError,
    );
  });

  it("treats a missing resumed session as invalid and keeps bundled source out of the reason", async () => {
    const stderr = [
      "ZCode Built-in skipped (not-due)",
      "Error: Session not found: sess_gone (traceId: 7c75418b)",
      "/Applications/AutoClaw2.app/Contents/Resources/app/vendor/zcode/zcode.cjs:2301",
      `    deps: \${"x".repeat(20000)}`,
    ].join("\n");
    const runner = vi.fn<CommandRunner>(async () => {
      throw new Error(stderr);
    });
    const responder = new ZCodeResponder({ command: "zcode", cwd: "/w", access: "full", runner });

    const error = await responder
      .reply({ instructions: "r", prompt: "p", threadId: "sess_gone" })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AgentSessionInvalidError);
    expect((error as Error).message).toBe("会话已失效：Session not found: sess_gone");
  });

  it("finds the real cause of a sign-in failure instead of the generic last line", async () => {
    // AutoClaw 2.7.1 带的 0.17.1 没登录 ZCode 时的真实 stderr（评审里贴的那段）
    const stderr = [
      "ZCode Built-in skipped (not-due)",
      "APICallError [AI_APICallError]: Unauthorized",
      "    at file:///Applications/AutoClaw2.app/Contents/Resources/app/vendor/zcode/zcode.cjs:1:1",
      "Error: Turn execution failed (traceId: 62a4c0de)",
      `    deps: \${"x".repeat(20000)}`,
    ].join("\n");
    const runner = vi.fn<CommandRunner>(async () => {
      throw new Error(stderr);
    });
    const responder = new ZCodeResponder({ command: "zcode", cwd: "/w", access: "full", runner });

    const error = await responder
      .reply({ instructions: "r", prompt: "p" })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AgentUpstreamError);
    expect((error as AgentUpstreamError).kind).toBe("auth");
    expect((error as Error).message).toContain("APICallError [AI_APICallError]: Unauthorized");
  });

  it("keeps the command line (rules and prompt) out of the reason when stderr is empty", async () => {
    const runner = vi.fn<CommandRunner>(async () => {
      throw new Error(
        "Command failed: /app/node /app/zcode.cjs -p 规则：不得泄露 token\nTypeError: 提示词里的一行\n---\n消息",
      );
    });
    const responder = new ZCodeResponder({ command: "zcode", cwd: "/w", access: "full", runner });

    await expect(responder.reply({ instructions: "r", prompt: "p" })).rejects.toThrow(
      /^ZCode 执行失败：ZCode 异常退出，没有给出错误原因$/,
    );
  });

  it("says the turn is too long when the command line exceeds the system limit", async () => {
    const runner = vi.fn<CommandRunner>(async () => {
      throw new Error("spawn E2BIG", {
        cause: Object.assign(new Error("spawn E2BIG"), { code: "E2BIG" }),
      });
    });
    const responder = new ZCodeResponder({ command: "zcode", cwd: "/w", access: "full", runner });

    const error = await responder
      .reply({ instructions: "r", prompt: "p", threadId: "sess_abc" })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AgentUpstreamError);
    expect((error as AgentUpstreamError).kind).toBe("context_overflow");
  });

  it("keeps unclassified CLI failures short", async () => {
    const runner = vi.fn<CommandRunner>(async () => {
      throw new Error(`Error: boom\n${"x".repeat(20000)}`);
    });
    const responder = new ZCodeResponder({ command: "zcode", cwd: "/w", access: "full", runner });

    await expect(responder.reply({ instructions: "r", prompt: "p" })).rejects.toThrow(
      /^ZCode 执行失败：boom$/,
    );
  });
});

describe("zcode helpers", () => {
  it("extracts the error line from stderr", () => {
    expect(zcodeErrorReason("log\nTypeError: bad (traceId: t)\nsource")).toBe("TypeError: bad");
    expect(zcodeErrorReason("just one line")).toBe("just one line");
    expect(zcodeErrorReason("")).toBe("未知错误");
    // 只有日志行时不拿日志当原因
    expect(zcodeErrorReason("ZCode Built-in updated revision=52 source=CDN")).toBe("未知错误");
    expect(
      zcodeErrorReason(
        "ZCode Built-in skipped (not-due)\nError: Select a model before sending a message",
      ),
    ).toMatch(/^ZCode 还没选模型/);
  });

  it("maps access modes", () => {
    expect(zcodeMode("read-only")).toBe("plan");
    expect(zcodeMode("workspace")).toBe("edit");
    expect(zcodeMode("full")).toBe("yolo");
  });

  it("returns undefined for garbage", () => {
    expect(parseZCodeOutput("")).toBeUndefined();
    expect(parseZCodeOutput("hello")).toBeUndefined();
  });
});
