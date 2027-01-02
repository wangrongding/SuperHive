// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  desktopBridge,
  type DesktopBridge,
  type DesktopPromptResult,
  type DesktopUpdatesApi,
} from "./desktop-bridge";
import { installDesktopPrompts } from "./desktop-prompts";
import { setLocalePreference } from "./i18n";
import { resetUpdateCenter } from "./update-center";
import { UpdateCorner } from "./update-corner";

const fn = () => () => undefined;
const terminal = {
  create: fn,
  write: fn,
  resize: fn,
  kill: fn,
  onData: fn,
  onExit: fn,
  onNewRequest: fn,
};

/** 假的桌面端：记下网页登记的监听和交回的回答，request()/cancel() 模拟主进程发来请求与定向撤销 */
function fakeDesktop(updates?: DesktopUpdatesApi, options: { withCancel?: boolean } = {}) {
  let listener: ((prompt: unknown) => void) | undefined;
  let cancelListener: ((id: number) => void) | undefined;
  const answers: Array<[number, DesktopPromptResult]> = [];
  const off = vi.fn(() => {
    listener = undefined;
  });
  const offCancel = vi.fn(() => {
    cancelListener = undefined;
  });
  const bridge = desktopBridge({
    version: 1,
    platform: "darwin",
    terminal,
    ...(updates ? { updates } : {}),
    prompts: {
      onRequest: vi.fn((next: (prompt: unknown) => void) => {
        listener = next;
        return off;
      }),
      ...(options.withCancel === false
        ? {}
        : {
            onCancel: vi.fn((next: (id: number) => void) => {
              cancelListener = next;
              return offCancel;
            }),
          }),
      answer: vi.fn((id: number, result: DesktopPromptResult) => {
        answers.push([id, result]);
      }),
    },
  })!;
  return {
    bridge,
    answers,
    off,
    offCancel,
    request: (prompt: unknown) => act(() => listener?.(prompt)),
    cancel: (id: number) => act(() => cancelListener?.(id)),
    get listening() {
      return Boolean(listener);
    },
    get listeningCancel() {
      return Boolean(cancelListener);
    },
  };
}

const joinPrompt = {
  id: 7,
  kind: "confirm",
  texts: {
    zh: {
      title: "要打开 192.168.1.8:8787 上的 # general 吗？",
      message: "服务器：http://192.168.1.8:8787\n身份：访客",
      confirmLabel: "加入",
      cancelLabel: "取消",
    },
    en: {
      title: "Open # general on 192.168.1.8:8787?",
      message: "Server: http://192.168.1.8:8787\nAs: Guest",
      confirmLabel: "Join",
      cancelLabel: "Cancel",
    },
  },
};

let uninstall: (() => void) | undefined;
afterEach(async () => {
  uninstall?.();
  uninstall = undefined;
  cleanup();
  resetUpdateCenter();
  setLocalePreference("zh-CN");
  await waitFor(() => expect(document.querySelector(".confirm-dialog-layer")).toBeNull());
  document.body.innerHTML = "";
});

describe("installDesktopPrompts", () => {
  it("浏览器里（没有桌面端）什么都不做", () => {
    expect(() => installDesktopPrompts(undefined)()).not.toThrow();
  });

  it("老版本桌面端没有 prompts：不登记、不报错", () => {
    const bridge = desktopBridge({ version: 1, platform: "darwin", terminal })!;
    expect(bridge.prompts).toBeUndefined();
    expect(() => installDesktopPrompts(bridge)()).not.toThrow();
  });

  it("桌面端要确认时在网页里弹统一的确认弹窗，点「加入」把 confirmed 交回去", async () => {
    const desktop = fakeDesktop();
    uninstall = installDesktopPrompts(desktop.bridge);
    expect(desktop.listening).toBe(true);
    desktop.request(joinPrompt);
    const dialog = await screen.findByRole("alertdialog", {
      name: "要打开 192.168.1.8:8787 上的 # general 吗？",
    });
    expect(dialog.textContent).toContain("服务器：http://192.168.1.8:8787");
    expect(desktop.answers).toEqual([]);
    fireEvent.click(within(dialog).getByRole("button", { name: "加入" }));
    await waitFor(() => expect(desktop.answers).toEqual([[7, "confirmed"]]));
  });

  it("只告诉人一件事的（acknowledge）只有一个按钮", async () => {
    const desktop = fakeDesktop();
    uninstall = installDesktopPrompts(desktop.bridge);
    const texts = {
      title: "登录后自动打开",
      message: "没能改",
      confirmLabel: "关闭",
      acknowledge: true,
    };
    desktop.request({ id: 9, kind: "confirm", texts: { zh: texts, en: texts } });
    const dialog = await screen.findByRole("alertdialog", { name: "登录后自动打开" });
    expect(
      within(dialog)
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual(["关闭"]);
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(desktop.answers).toEqual([[9, "confirmed"]]));
  });

  it("点「取消」、按 Esc 都交回 canceled", async () => {
    const desktop = fakeDesktop();
    uninstall = installDesktopPrompts(desktop.bridge);
    desktop.request(joinPrompt);
    let dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(desktop.answers).toEqual([[7, "canceled"]]));
    await waitFor(() => expect(document.querySelector(".confirm-dialog-layer")).toBeNull());

    desktop.request({ ...joinPrompt, id: 8 });
    dialog = await screen.findByRole("alertdialog");
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() =>
      expect(desktop.answers).toEqual([
        [7, "canceled"],
        [8, "canceled"],
      ]),
    );
  });

  it("按网页自己的界面语言挑文案（和系统语言不一样时也跟网页走）", async () => {
    setLocalePreference("en");
    const desktop = fakeDesktop();
    uninstall = installDesktopPrompts(desktop.bridge);
    desktop.request(joinPrompt);
    const dialog = await screen.findByRole("alertdialog", {
      name: "Open # general on 192.168.1.8:8787?",
    });
    expect(within(dialog).getByRole("button", { name: "Join" })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(desktop.answers).toEqual([[7, "canceled"]]));
  });

  it("菜单「检查新版本…」：网页自己查一次，结果在右下角说，交回 started", async () => {
    const updates: DesktopUpdatesApi = {
      get: vi.fn(async () => null),
      open: vi.fn(async () => true),
      dismiss: vi.fn(async () => true),
      onChange: vi.fn(() => () => undefined),
      checkNow: vi.fn(async () => ({ status: "latest" as const, currentVersion: "0.7.1" })),
    };
    render(<UpdateCorner desktopApi={updates} />);
    const desktop = fakeDesktop(updates);
    uninstall = installDesktopPrompts(desktop.bridge);
    desktop.request({ id: 3, kind: "update-check" });
    expect(desktop.answers).toEqual([[3, "started"]]);
    await screen.findByText("已是最新版本 0.7.1");
    expect(updates.checkNow).toHaveBeenCalledTimes(1);
  });

  it("这个桌面端的网页接口不能检查更新：交回 unsupported，让桌面端自己处理", () => {
    const desktop = fakeDesktop();
    uninstall = installDesktopPrompts(desktop.bridge);
    desktop.request({ id: 4, kind: "update-check" });
    expect(desktop.answers).toEqual([[4, "unsupported"]]);
  });

  it("不认识的请求交回 unsupported；连 id 都没有、形状不对的不理", async () => {
    const desktop = fakeDesktop();
    uninstall = installDesktopPrompts(desktop.bridge);
    desktop.request({ id: 5, kind: "something-new" });
    desktop.request({ id: 6, kind: "confirm", texts: { zh: { title: "缺按钮" } } });
    desktop.request({ kind: "confirm", texts: joinPrompt.texts });
    desktop.request(null);
    desktop.request("confirm");
    expect(desktop.answers).toEqual([
      [5, "unsupported"],
      [6, "unsupported"],
    ]);
    expect(document.querySelector(".confirm-dialog-layer")).toBeNull();
  });

  it("卸下时取消登记", () => {
    const desktop = fakeDesktop();
    installDesktopPrompts(desktop.bridge)();
    expect(desktop.off).toHaveBeenCalledTimes(1);
    expect(desktop.offCancel).toHaveBeenCalledTimes(1);
  });

  it("按请求 id 定向撤销只关闭对应的旧确认框，不回传多余回答且不误伤无关确认与检查更新", async () => {
    const trigger = document.createElement("button");
    document.body.append(trigger);
    trigger.focus();

    const updates: DesktopUpdatesApi = {
      get: vi.fn(async () => null),
      open: vi.fn(async () => true),
      dismiss: vi.fn(async () => true),
      onChange: vi.fn(() => () => undefined),
      checkNow: vi.fn(async () => ({ status: "latest" as const, currentVersion: "0.9.11" })),
    };
    render(<UpdateCorner desktopApi={updates} />);
    const desktop = fakeDesktop(updates);
    uninstall = installDesktopPrompts(desktop.bridge);
    expect(desktop.listeningCancel).toBe(true);

    // 1) 单个旧邀请确认框显示后收到按 id 撤销 → 立即关闭、焦点回原处、不额外回传 answer
    desktop.request(joinPrompt);
    await screen.findByRole("alertdialog", {
      name: "要打开 192.168.1.8:8787 上的 # general 吗？",
    });
    desktop.cancel(999); // 不认识的 id 直接忽略
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    desktop.cancel(7);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    await waitFor(() => expect(document.querySelector(".confirm-dialog-layer")).toBeNull());
    expect(desktop.answers).toEqual([]);

    // 2) 同时开着旧邀请确认框与无关退出确认框：只撤销旧邀请 id，退出确认框和 update-check 完好保留
    desktop.request({ ...joinPrompt, id: 11 });
    await screen.findByRole("alertdialog", {
      name: "要打开 192.168.1.8:8787 上的 # general 吗？",
    });
    const quitTexts = { title: "退出后 Hive 会停止", confirmLabel: "退出", cancelLabel: "取消" };
    desktop.request({ id: 12, kind: "confirm", texts: { zh: quitTexts, en: quitTexts } });
    const quitDialog = await screen.findByRole("alertdialog", { name: "退出后 Hive 会停止" });

    desktop.cancel(11);
    expect(
      screen.queryByRole("alertdialog", { name: "要打开 192.168.1.8:8787 上的 # general 吗？" }),
    ).toBeNull();
    expect(screen.getByRole("alertdialog", { name: "退出后 Hive 会停止" })).toBe(quitDialog);

    desktop.request({ id: 13, kind: "update-check" });
    expect(desktop.answers).toEqual([[13, "started"]]);
    await screen.findByText("已是最新版本 0.9.11");

    fireEvent.click(within(quitDialog).getByRole("button", { name: "取消" }));
    await waitFor(() =>
      expect(desktop.answers).toEqual([
        [13, "started"],
        [12, "canceled"],
      ]),
    );
  });

  it("老版本桌面端没有 prompts.onCancel 时照常工作不报错", async () => {
    const desktop = fakeDesktop(undefined, { withCancel: false });
    expect(desktop.bridge.prompts?.onCancel).toBeUndefined();
    uninstall = installDesktopPrompts(desktop.bridge);
    desktop.request(joinPrompt);
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "加入" }));
    await waitFor(() => expect(desktop.answers).toEqual([[7, "confirmed"]]));
  });
});

describe("desktopBridge prompts", () => {
  it("形状不对只去掉这一项，其它能力照常；onCancel 异常时只去掉 onCancel", () => {
    const broken = desktopBridge({
      version: 1,
      platform: "darwin",
      terminal,
      prompts: { onRequest: fn },
    }) as DesktopBridge;
    expect(broken.terminal).toBe(terminal);
    expect(broken.prompts).toBeUndefined();

    const partial = desktopBridge({
      version: 1,
      platform: "darwin",
      terminal,
      prompts: { onRequest: fn, answer: fn, onCancel: "bad" },
    }) as DesktopBridge;
    expect(partial.prompts?.onRequest).toBe(fn);
    expect(partial.prompts?.answer).toBe(fn);
    expect(partial.prompts && "onCancel" in partial.prompts).toBe(false);
  });
});
