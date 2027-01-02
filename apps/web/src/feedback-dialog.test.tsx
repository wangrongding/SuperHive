// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";
import type { LocalAgentsState } from "./local-agents";
import { FeedbackDialog } from "./feedback-dialog";
import { copyTextToClipboard } from "./clipboard";
import * as confirmation from "./confirm-dialog";
import { setLocalePreference } from "./i18n";

vi.mock("./clipboard", () => ({ copyTextToClipboard: vi.fn(async () => undefined) }));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  setLocalePreference("zh-CN");
});

const codex = {
  tool: "codex",
  name: "Codex",
  status: "ok",
  version: "0.100.0",
  latest: null,
  updateAvailable: false,
  installations: [],
};

/** 运行时版本读完（读的时候那一块显示「正在读取运行时版本…」） */
async function runtimesLoaded(text = "正在读取运行时版本…") {
  await waitFor(() => expect(screen.queryByText(text)).toBeNull());
}

function props(
  patch: Partial<ComponentProps<typeof FeedbackDialog>> = {},
): ComponentProps<typeof FeedbackDialog> {
  return {
    local: {
      enabled: true,
      mode: "local",
      hostPlatform: "darwin",
      agents: [{ id: "local-1", name: "local-agent", access: "workspace", status: "running" }],
      agentClis: vi.fn(async () => ({ tools: [codex] })),
      logs: vi.fn(async () => []),
      refreshAgents: vi.fn(async () => undefined),
    } as unknown as LocalAgentsState,
    meta: undefined,
    participants: [
      {
        type: "agent",
        username: "local-agent",
        status: "online",
        id: crypto.randomUUID(),
        roomId: "test",
        joinedAt: new Date().toISOString(),
        lastSeenAt: new Date().toISOString(),
      },
    ],
    canContribute: true,
    onContribute: vi.fn(async () => true),
    onClose: vi.fn(),
    ...patch,
  };
}

function fill() {
  fireEvent.change(screen.getByLabelText("标题"), { target: { value: "Settings fail" } });
  fireEvent.change(screen.getByLabelText("描述"), {
    target: { value: "token=secret /Users/alice/app Settings do not open" },
  });
}

function button(name: string) {
  return screen.getByRole("button", { name });
}

function assign() {
  fireEvent.click(screen.getByRole("combobox", { name: "本机 Agent" }));
  fireEvent.click(screen.getByRole("option", { name: /local-agent.*在线/ }));
  fireEvent.change(screen.getByLabelText("贡献目录"), {
    target: { value: "superhive-contribution" },
  });
}

describe("feedback dialog", () => {
  it("keeps generic feedback blank but explicitly prefills an incident entry without private error text", async () => {
    const recentIncident = {
      source: "web",
      status: "open",
      title: "TypeError: private-room",
      count: 3,
      samples: [],
    } as unknown as ComponentProps<typeof FeedbackDialog>["recentIncident"];
    const view = render(<FeedbackDialog {...props({ recentIncident })} />);
    expect((screen.getByLabelText("标题") as HTMLInputElement).value).toBe("");
    expect((screen.getByLabelText("描述") as HTMLTextAreaElement).value).toBe("");
    view.unmount();
    render(<FeedbackDialog {...props({ recentIncident, prefillIncident: true })} />);
    expect((screen.getByLabelText("标题") as HTMLInputElement).value).toBe("web: TypeError");
    expect((screen.getByLabelText("描述") as HTMLTextAreaElement).value).toContain("web");
    expect((screen.getByLabelText("描述") as HTMLTextAreaElement).value).not.toContain(
      "private-room",
    );
    await runtimesLoaded();
    expect((screen.getByLabelText("附上最近故障单摘要") as HTMLInputElement).checked).toBe(false);
    fireEvent.click(screen.getByLabelText("附上最近故障单摘要"));
    fireEvent.click(button("预览最终正文"));
    const body = (screen.getByLabelText("反馈正文") as HTMLTextAreaElement).value;
    expect(body).toContain("### 故障单摘要");
    expect(body).not.toContain("private-room");
  });

  it("keeps optional steps and diagnostic choices independent when changing type or returning from preview", async () => {
    render(<FeedbackDialog {...props()} />);
    await runtimesLoaded();
    fill();
    fireEvent.click(screen.getByText("复现步骤与结果（可选）"));
    fireEvent.change(screen.getByLabelText("复现步骤"), { target: { value: "Open settings" } });
    fireEvent.click(screen.getByLabelText("环境与版本"));
    const bug = screen.getByRole("radio", { name: "报告问题" });
    fireEvent.keyDown(bug, { key: "ArrowRight" });
    expect(screen.getByRole("radio", { name: "建议功能" }).getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(screen.queryByLabelText("复现步骤")).toBeNull();
    fireEvent.click(button("全选"));
    expect(screen.getAllByRole("checkbox", { checked: true })).toHaveLength(2);
    fireEvent.click(button("全部取消"));
    fireEvent.click(button("预览最终正文"));
    expect((screen.getByLabelText("反馈正文") as HTMLTextAreaElement).value).not.toMatch(
      /诊断信息|Open settings/,
    );
    expect(document.activeElement).toBe(screen.getByRole("dialog"));
    fireEvent.click(button("返回编辑"));
    fireEvent.click(screen.getByRole("radio", { name: "报告问题" }));
    expect((screen.getByLabelText("复现步骤") as HTMLTextAreaElement).value).toBe("Open settings");
    expect(
      (screen.getByRole("checkbox", { checked: true }) as HTMLInputElement).labels?.[0]
        ?.textContent,
    ).toContain("Agent 运行时");
    fireEvent.click(button("预览最终正文"));
    expect((screen.getByLabelText("反馈正文") as HTMLTextAreaElement).value).toContain(
      "Open settings",
    );
  });

  it("keeps text on a cancelled close and lets the author discard it explicitly", async () => {
    const confirm = vi
      .spyOn(confirmation, "confirmAction")
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const initial = props();
    render(<FeedbackDialog {...initial} />);
    await runtimesLoaded();
    fill();
    const title = screen.getByLabelText("标题");
    fireEvent.keyDown(title, { key: "Escape", isComposing: true });
    expect(confirm).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.keyDown(title, { key: "Escape" });
    });
    expect(initial.onClose).not.toHaveBeenCalled();
    expect((title as HTMLInputElement).value).toBe("Settings fail");
    await act(async () => {
      fireEvent.keyDown(title, { key: "Escape" });
    });
    expect(initial.onClose).toHaveBeenCalledTimes(1);
  });

  it("retries only the failed source and never includes its error text", async () => {
    const loadDiagnostics = vi
      .fn()
      .mockRejectedValueOnce(new Error("private response"))
      .mockResolvedValueOnce({ failures: [] });
    const initial = props({ loadDiagnostics });
    render(<FeedbackDialog {...initial} />);
    fill();
    fireEvent.click(await screen.findByRole("button", { name: "读取失败，重试" }));
    expect(await screen.findByText("近期无失败")).toBeTruthy();
    expect(loadDiagnostics).toHaveBeenCalledTimes(2);
    expect(initial.local.agentClis).toHaveBeenCalledTimes(1);
    fireEvent.click(button("预览最终正文"));
    const text = (screen.getByLabelText("反馈正文") as HTMLTextAreaElement).value;
    expect(text).toContain("Settings do not open");
    expect(text).not.toMatch(/private response|近期无失败|最近失败的调用/);
  });
  it("freezes the preview so late runtime diagnostics cannot silently change the submitted report", async () => {
    const initial = props();
    let resolveTools: (tools: unknown) => void = () => undefined;
    initial.local.agentClis = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveTools = resolve;
        }),
    ) as LocalAgentsState["agentClis"];
    render(<FeedbackDialog {...initial} />);
    fill();
    fireEvent.click(screen.getByRole("button", { name: "预览最终正文" }));
    const before = screen.getByRole("region", { name: "最终正文预览" }).textContent;
    await act(async () => resolveTools({ tools: [codex] }));
    expect(screen.getByRole("region", { name: "最终正文预览" }).textContent).toBe(before);
    fireEvent.click(screen.getByRole("button", { name: "复制正文" }));
    await waitFor(() => expect(copyTextToClipboard).toHaveBeenCalled());
    expect(vi.mocked(copyTextToClipboard).mock.calls[0]![0]).not.toContain("Codex: 0.100.0");
  });
  it("previews redacted text, allows removing diagnostics and opens only a generated GitHub URL", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    render(<FeedbackDialog {...props()} />);
    expect(screen.getByRole("button", { name: "预览最终正文" }).hasAttribute("disabled")).toBe(
      true,
    );
    fill();
    await runtimesLoaded();
    fireEvent.click(screen.getByRole("checkbox", { name: "Agent 运行时" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "环境与版本" }));
    fireEvent.click(screen.getByRole("button", { name: "预览最终正文" }));
    const preview = screen.getByRole("region", { name: "最终正文预览" });
    expect(preview.textContent).not.toContain("secret");
    expect(preview.textContent).not.toContain("alice");
    expect(preview.textContent).not.toContain("SuperHive:");
    expect(preview.textContent).not.toContain("Codex: 0.100.0");
    fireEvent.click(screen.getByRole("button", { name: "去 GitHub 确认提交" }));
    expect(open).toHaveBeenCalledWith(
      expect.stringContaining("https://github.com/wangrongding/SuperHive/issues/new?"),
      "_blank",
      "noopener,noreferrer",
    );
    expect(new URL(open.mock.calls[0]![0] as string).searchParams.get("description")).not.toContain(
      "secret",
    );
    await screen.findByRole("status");
    fireEvent.click(screen.getByRole("button", { name: "返回编辑" }));
    expect((screen.getByLabelText("描述") as HTMLTextAreaElement).value).toContain("token=secret");
  });

  it("prefills from a failed invocation and lets every block be unchecked", async () => {
    const local = props().local;
    local.agents = [
      {
        id: "agent-1",
        name: "rd-opencode",
        provider: "opencode",
        access: "workspace",
        status: "running",
      },
    ] as unknown as LocalAgentsState["agents"];
    // 预览包含真实的 Git 提交号，示例值选用十六进制以外的字符，避免误报。
    const sampleToken = "xyz";
    local.logs = vi.fn(async () => [
      "[hive] 已加入 #private-room",
      `OpenCode 意外退出（code=1）：ERROR Unrecognized flag: --cwd token=${sampleToken} /Users/alice/x`,
    ]);
    local.agentClis = vi.fn(async () => ({
      tools: [
        {
          ...codex,
          tool: "opencode",
          name: "OpenCode",
          version: "1.0.3",
          installations: [
            { path: "/Users/alice/.opencode/bin/opencode", version: "1.0.3", runnable: true },
          ],
        },
      ],
    })) as unknown as LocalAgentsState["agentClis"];
    const loadDiagnostics = vi.fn(async () => ({
      host: { platform: "darwin", arch: "arm64", release: "25.1.0", node: "v22.11.0" },
      failures: [
        {
          at: "2026-12-01T17:32:01.000Z",
          agentName: "rd-opencode",
          provider: "opencode",
          status: "failed" as const,
          attempts: 3,
          detail: "Unrecognized flag: --cwd",
        },
      ],
    }));
    const now = new Date().toISOString();
    render(
      <FeedbackDialog
        {...props({
          local,
          loadDiagnostics,
          target: {
            kind: "invocation",
            invocation: {
              id: crypto.randomUUID(),
              roomId: "private-room",
              messageId: crypto.randomUUID(),
              agentId: crypto.randomUUID(),
              agentName: "rd-opencode",
              requesterName: "alice",
              requesterType: "human",
              status: "failed",
              attempts: 3,
              detail: "连续失败 3 次：OpenCode 意外退出（code=1）：ERROR Unrecognized flag: --cwd",
              createdAt: now,
              updatedAt: now,
            },
          },
        })}
      />,
    );
    expect((screen.getByLabelText("标题") as HTMLInputElement).value).toBe(
      "OpenCode: CLI 版本对不上",
    );
    expect((screen.getByLabelText("描述") as HTMLTextAreaElement).value).toContain(
      "Unrecognized flag: --cwd",
    );
    // 出问题的那次调用和那个 Agent 先展开
    expect(screen.getByText(/OpenCode 不认识 SuperHive 传给它的参数/)).toBeTruthy();
    await runtimesLoaded();
    await waitFor(() => expect(screen.queryByText("正在读取日志…")).toBeNull());
    await waitFor(() => expect(screen.queryByText("正在读取…")).toBeNull());
    expect(
      screen.getByText(/CLI: OpenCode: 1.0.3 · 正常 · ~\/.opencode\/bin\/opencode/),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "预览最终正文" }));
    let preview = screen.getByRole("region", { name: "最终正文预览" }).textContent ?? "";
    expect(preview).toContain("#[room]");
    expect(preview).toContain("Node: 22.11.0");
    expect(preview).toContain("rd-opencode · OpenCode 1.0.3 · 失败 · 第 3 次执行");
    expect(preview).not.toMatch(/private-room|alice/);
    expect(preview).not.toContain(sampleToken);
    expect(preview).toContain("token=[redacted]");

    fireEvent.click(screen.getByRole("button", { name: "返回编辑" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Agent 日志（最后 40 行，已脱敏）" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "最近失败的调用" }));
    fireEvent.click(screen.getByRole("button", { name: "预览最终正文" }));
    preview = screen.getByRole("region", { name: "最终正文预览" }).textContent ?? "";
    expect(preview).not.toContain("已加入");
    expect(preview).not.toContain("最近失败的调用");
    expect(preview).toContain("这次调用");
  });

  it("does not open a long URL and surfaces clipboard failures without losing the preview", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    render(<FeedbackDialog {...props()} />);
    fill();
    fireEvent.change(screen.getByLabelText("描述"), { target: { value: "长正文 ".repeat(1_000) } });
    fireEvent.click(screen.getByRole("button", { name: "预览最终正文" }));
    vi.mocked(copyTextToClipboard).mockRejectedValueOnce(new Error("denied"));
    expect(screen.queryByRole("link", { name: "打开 GitHub" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "复制正文" }));
    expect((await screen.findByRole("alert")).textContent).toContain("手动复制");
    const text = screen.getByLabelText("反馈正文") as HTMLTextAreaElement;
    expect(text.selectionStart).toBe(0);
    expect(text.selectionEnd).toBe(text.value.length);
    expect(document.activeElement).toBe(text);
    expect(open).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "复制正文" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("正文较长"));
    expect(open).not.toHaveBeenCalled();
    const link = screen.getByRole("link", { name: "打开 GitHub" }) as HTMLAnchorElement;
    expect(link.href.length).toBeLessThan(2_000);
    expect(new URL(link.href).searchParams.has("body")).toBe(false);
    expect(vi.mocked(copyTextToClipboard).mock.calls.at(-1)?.[0]).toContain("长正文");
  });

  it("offers feature feedback without hidden bug fields and renders English", async () => {
    setLocalePreference("en");
    render(<FeedbackDialog {...props()} />);
    fireEvent.click(screen.getByRole("radio", { name: "Suggest a feature" }));
    expect(screen.queryByLabelText("Steps to reproduce")).toBeNull();
    expect(screen.getByRole("dialog", { name: "Feedback and contributing" })).toBeTruthy();
    await runtimesLoaded("Reading runtime versions…");
    expect(
      (screen.getByRole("checkbox", { name: "Agent runtimes" }) as HTMLInputElement).checked,
    ).toBe(false);
  });

  it("requires an explicit local Agent and directory and avoids double dispatch or uncertain retries", async () => {
    let finish: (confirmed: boolean) => void = () => undefined;
    const onContribute = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve;
        }),
    );
    render(<FeedbackDialog {...props({ onContribute, startContributing: true })} />);
    fill();
    expect(button("预览任务").hasAttribute("disabled")).toBe(true);
    assign();
    fireEvent.click(screen.getByRole("button", { name: "预览任务" }));
    const task = (screen.getByLabelText("任务正文") as HTMLTextAreaElement).value;
    expect(task).not.toContain("token=secret");
    expect(onContribute).not.toHaveBeenCalled();
    const send = screen.getByRole("button", { name: "确认交给 Agent" });
    fireEvent.click(send);
    fireEvent.click(send);
    expect(onContribute).toHaveBeenCalledTimes(1);
    expect(onContribute).toHaveBeenCalledWith("local-agent", task);
    expect(onContribute).toHaveBeenCalledWith(
      "local-agent",
      expect.stringContaining("hive_ask_human"),
    );
    await act(async () => finish(false));
    expect(screen.getByRole("status").textContent).toContain("未收到回执");
    expect(screen.queryByRole("button", { name: "确认交给 Agent" })).toBeNull();
    expect(screen.getByRole("button", { name: "完成" })).toBeTruthy();
  });

  it("returns to the Agent picker from a blank area but leaves other inputs focused", async () => {
    render(<FeedbackDialog {...props({ startContributing: true })} />);
    await runtimesLoaded();
    const picker = screen.getByRole("combobox");
    const dialog = screen.getByRole("dialog");
    fireEvent.click(picker);
    fireEvent.pointerDown(screen.getByRole("heading", { name: "反馈与共建" }));
    dialog.focus();
    await waitFor(() => expect(document.activeElement).toBe(picker));
    const input = screen.getByLabelText("贡献目录");
    fireEvent.click(picker);
    fireEvent.pointerDown(input);
    input.focus();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(document.activeElement).toBe(input);
  });

  it("checks the issue, the current room, and Agent availability again before sending", async () => {
    const initial = props({ roomId: "room-a" });
    const { rerender } = render(<FeedbackDialog {...initial} />);
    await runtimesLoaded();
    fill();
    fireEvent.click(button("让我的 Agent 来修"));
    assign();
    const issue = screen.getByLabelText("关联 issue（可选）");
    fireEvent.change(issue, { target: { value: "https://example.invalid/issues/5" } });
    expect(issue.getAttribute("aria-invalid")).toBe("true");
    expect(button("预览任务").hasAttribute("disabled")).toBe(true);
    fireEvent.change(issue, {
      target: { value: "https://github.com/wangrongding/SuperHive/issues/5" },
    });
    fireEvent.click(button("预览任务"));
    expect((screen.getByLabelText("任务正文") as HTMLTextAreaElement).value).toContain(
      "SuperHive/issues/5",
    );
    expect(screen.queryByRole("button", { name: "去 GitHub 确认提交" })).toBeNull();
    const replacement = { ...initial.local.agents[0]!, id: "local-2" };
    for (const patch of [
      { roomId: "room-b" },
      { participants: [] },
      { canContribute: false },
      { local: { ...initial.local, agents: [replacement] } },
      {
        local: { ...initial.local, agents: [{ ...initial.local.agents[0]!, name: "renamed" }] },
        participants: [{ ...initial.participants[0]!, username: "renamed" }],
      },
    ]) {
      rerender(<FeedbackDialog {...initial} {...patch} />);
      const send = button("确认交给 Agent");
      expect(send.getAttribute("aria-disabled")).toBe("true");
      fireEvent.click(send);
      expect(screen.getByRole("alert")).toBeTruthy();
    }
    expect(initial.onContribute).not.toHaveBeenCalled();
  });

  it("ignores a second click at the preview button and allows retry after a known failure", async () => {
    const onContribute = vi
      .fn()
      .mockRejectedValueOnce(new Error("Disconnected"))
      .mockResolvedValueOnce(true);
    render(<FeedbackDialog {...props({ onContribute, startContributing: true })} />);
    await runtimesLoaded();
    fill();
    assign();
    const spot = { detail: 1, clientX: 210, clientY: 405 };
    const previewButton = button("预览任务");
    const sendClick = new MouseEvent("click", { bubbles: true, ...spot });
    fireEvent(previewButton, sendClick);
    const send = button("确认交给 Agent");
    const repeat = new MouseEvent("click", { bubbles: true, ...spot, detail: 2 });
    Object.defineProperty(repeat, "timeStamp", { value: sendClick.timeStamp + 40 });
    fireEvent(send, repeat);
    expect(onContribute).not.toHaveBeenCalled();
    fireEvent.click(send);
    expect((await screen.findByRole("alert")).textContent).toBe("Disconnected");
    fireEvent.click(send);
    expect((await screen.findByRole("status")).textContent).toContain("任务已保存到房间");
    expect(screen.getByRole("dialog", { name: "任务发送结果" })).toBeTruthy();
    expect(screen.queryByText(/确认后发送/)).toBeNull();
    expect(onContribute).toHaveBeenCalledTimes(2);
    expect(onContribute.mock.calls[1]).toEqual(onContribute.mock.calls[0]);
    expect(document.activeElement).toBe(screen.getByRole("dialog"));
  });

  it("does not offer local dispatch to visitors or remote users", async () => {
    const onContribute = vi.fn();
    render(
      <FeedbackDialog
        {...props({ canContribute: false, onContribute, startContributing: true })}
      />,
    );
    fill();
    expect(screen.queryByRole("option", { name: "local-agent" })).toBeNull();
    expect(screen.getByRole("button", { name: "预览任务" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("alert").textContent).toContain("房主");
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(onContribute).not.toHaveBeenCalled();
    await runtimesLoaded();
  });
});
