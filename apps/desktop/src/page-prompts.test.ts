import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { PagePrompt } from "./ipc-contract.js";
import { PagePrompts, type PagePromptRequest } from "./page-prompts.js";

const confirm: PagePromptRequest = {
  kind: "confirm",
  texts: {
    zh: {
      title: "要打开 example.com 上的 # general 吗？",
      confirmLabel: "加入",
      cancelLabel: "取消",
    },
    en: { title: "Open # general on example.com?", confirmLabel: "Join", cancelLabel: "Cancel" },
  },
};

/** 主窗口和网页的样子可以随时改；send 记下发给网页的请求，canceled 记下按 id 撤销的在途请求 */
function setup({ window = true } = {}) {
  const state = { window, delivered: true };
  const sent: PagePrompt[] = [];
  const canceled: number[] = [];
  const send = vi.fn((prompt: PagePrompt) => {
    if (!state.delivered) return false;
    sent.push(prompt);
    return true;
  });
  const cancel = vi.fn((id: number) => {
    canceled.push(id);
  });
  const prompts = new PagePrompts({ send, cancel, hasWindow: () => state.window });
  return { state, sent, canceled, send, cancel, prompts };
}

/** 网页载好、在接请求 */
function pageUp(prompts: PagePrompts) {
  prompts.listen(true);
  prompts.ready();
}

async function settled<T>(promise: Promise<T>): Promise<T | "pending"> {
  return Promise.race([promise, new Promise<"pending">((r) => setTimeout(() => r("pending"), 0))]);
}

describe("PagePrompts", () => {
  it("主窗口里的网页载好且在接：请求发给网页，不退回系统对话框，网页的回答原样交回", async () => {
    const { prompts, sent } = setup();
    pageUp(prompts);
    const asked = prompts.ask(confirm);
    expect(sent).toEqual([{ id: expect.any(Number), ...confirm }]);
    expect(await settled(asked)).toBe("pending");
    prompts.answer({ id: sent[0]!.id, result: "confirmed" });
    expect(await asked).toEqual({ handled: true, result: "confirmed" });
  });

  it("取消也算网页处理了（调用方什么都不做，不再弹系统框）", async () => {
    const { prompts, sent } = setup();
    pageUp(prompts);
    const asked = prompts.ask(confirm);
    prompts.answer({ id: sent[0]!.id, result: "canceled" });
    expect(await asked).toEqual({ handled: true, result: "canceled" });
  });

  it("检查更新交给网页后网页回 started 就算处理了", async () => {
    const { prompts, sent } = setup();
    pageUp(prompts);
    const asked = prompts.ask({ kind: "update-check" });
    expect(sent).toEqual([{ id: expect.any(Number), kind: "update-check" }]);
    prompts.answer({ id: sent[0]!.id, result: "started" });
    expect(await asked).toEqual({ handled: true, result: "started" });
  });

  it("网页还没画好（启动、刷新时加载画面盖着）：先排队，画好了再发", async () => {
    const { prompts, sent } = setup();
    const asked = prompts.ask(confirm);
    prompts.listen(true);
    expect(sent).toEqual([]);
    expect(await settled(asked)).toBe("pending");
    prompts.ready();
    expect(sent).toHaveLength(1);
    prompts.answer({ id: sent[0]!.id, result: "confirmed" });
    expect(await asked).toEqual({ handled: true, result: "confirmed" });
  });

  it("画好以后才登记在接的（顺序反过来）也照样发出去", async () => {
    const { prompts, sent } = setup();
    prompts.ready();
    prompts.listen(false); // 先来一个多余的取消登记，不会变成负数
    const asked = prompts.ask(confirm);
    // 画好了却没人接，是老网页：直接退回
    expect(await asked).toEqual({ handled: false });
    const again = prompts.ask(confirm);
    expect(await again).toEqual({ handled: false });
    prompts.listen(true);
    const third = prompts.ask(confirm);
    expect(sent).toHaveLength(1);
    prompts.answer({ id: sent[0]!.id, result: "canceled" });
    expect(await third).toEqual({ handled: true, result: "canceled" });
  });

  it("排队时网页画好了却没人接（老版本 Hive 的网页）：排着的全部退回系统对话框", async () => {
    const { prompts, sent } = setup();
    const first = prompts.ask(confirm);
    const second = prompts.ask({ kind: "update-check" });
    prompts.ready();
    expect(sent).toEqual([]);
    expect(await first).toEqual({ handled: false });
    expect(await second).toEqual({ handled: false });
  });

  it("没有主窗口：直接退回系统对话框，不排队", async () => {
    const { prompts, sent } = setup({ window: false });
    pageUp(prompts);
    expect(await prompts.ask(confirm)).toEqual({ handled: false });
    expect(sent).toEqual([]);
  });

  it("发不出去（窗口刚好在销毁）也退回", async () => {
    const { prompts, state } = setup();
    pageUp(prompts);
    state.delivered = false;
    expect(await prompts.ask(confirm)).toEqual({ handled: false });
  });

  it("加载画面停在出错页上：排着的退回，之后来的也直接退回；重新加载后恢复", async () => {
    const { prompts, sent } = setup();
    const queued = prompts.ask(confirm);
    prompts.fail();
    expect(await queued).toEqual({ handled: false });
    pageUp(prompts);
    // 页面虽然在、也在接，但被出错页盖着：仍然退回
    expect(await prompts.ask(confirm)).toEqual({ handled: false });
    expect(sent).toEqual([]);
    // 点「重试」后网页重新加载、画好
    prompts.reset();
    pageUp(prompts);
    const asked = prompts.ask(confirm);
    expect(sent).toHaveLength(1);
    prompts.answer({ id: sent[0]!.id, result: "confirmed" });
    expect(await asked).toEqual({ handled: true, result: "confirmed" });
  });

  it("问到一半网页刷新或崩溃：没回答的重新排队，新页面画好后再问一遍", async () => {
    const { prompts, sent } = setup();
    pageUp(prompts);
    const asked = prompts.ask(confirm);
    expect(sent).toHaveLength(1);
    prompts.reset();
    // 旧页面迟到的回答不算数
    prompts.answer({ id: sent[0]!.id, result: "confirmed" });
    expect(await settled(asked)).toBe("pending");
    pageUp(prompts);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
    prompts.answer({ id: sent[1]!.id, result: "canceled" });
    expect(await asked).toEqual({ handled: true, result: "canceled" });
  });

  it("网页说不认这种请求：这一条退回系统对话框", async () => {
    const { prompts, sent } = setup();
    pageUp(prompts);
    const asked = prompts.ask({ kind: "update-check" });
    prompts.answer({ id: sent[0]!.id, result: "unsupported" });
    expect(await asked).toEqual({ handled: false });
  });

  it("形状不对、不认识的回答一律不理", async () => {
    const { prompts, sent } = setup();
    pageUp(prompts);
    const asked = prompts.ask(confirm);
    const id = sent[0]!.id;
    for (const bad of [
      null,
      "confirmed",
      { id },
      { id: String(id), result: "confirmed" },
      { id, result: "yes" },
      { id: id + 100, result: "confirmed" },
    ]) {
      prompts.answer(bad);
    }
    expect(await settled(asked)).toBe("pending");
    prompts.answer({ id, result: "confirmed" });
    // 同一条只认第一次回答
    prompts.answer({ id, result: "canceled" });
    expect(await asked).toEqual({ handled: true, result: "confirmed" });
  });

  it("同时问好几条：各自按 id 回答，互不串", async () => {
    const { prompts, sent } = setup();
    pageUp(prompts);
    const a = prompts.ask(confirm);
    const b = prompts.ask(confirm);
    expect(new Set(sent.map((prompt) => prompt.id)).size).toBe(2);
    prompts.answer({ id: sent[1]!.id, result: "canceled" });
    prompts.answer({ id: sent[0]!.id, result: "confirmed" });
    expect(await a).toEqual({ handled: true, result: "confirmed" });
    expect(await b).toEqual({ handled: true, result: "canceled" });
  });

  it("主窗口没了：排着的和问到一半的都退回", async () => {
    const { prompts, state } = setup();
    pageUp(prompts);
    const inflight = prompts.ask(confirm);
    prompts.reset();
    const queued = prompts.ask(confirm);
    state.window = false;
    prompts.windowGone();
    expect(await inflight).toEqual({ handled: false });
    expect(await queued).toEqual({ handled: false });
  });

  it("退出时没回答的都当取消，不再弹任何框", async () => {
    const { prompts } = setup();
    pageUp(prompts);
    const inflight = prompts.ask(confirm);
    prompts.reset();
    const queued = prompts.ask({ kind: "update-check" });
    prompts.dispose();
    expect(await inflight).toEqual({ handled: true, result: "canceled" });
    expect(await queued).toEqual({ handled: true, result: "canceled" });
    // 之后再问也不弹
    expect(await prompts.ask(confirm)).toEqual({ handled: true, result: "canceled" });
  });

  it("cancelScope 只取消排队和在途中同作用域的邀请请求（含 join 与回退 confirm），不外泄 scope 且不误伤无关确认和检查更新", async () => {
    const { prompts, sent } = setup();
    pageUp(prompts);

    // 在途中的邀请 join、邀请回退 confirmRemote 与无关退出 confirm
    const inflightJoin = prompts.ask(
      { kind: "join", url: "http://10.0.0.1:8787/#r1" },
      { scope: "invite" },
    );
    const inflightInviteConfirm = prompts.ask(confirm, { scope: "invite" });
    const inflightQuitConfirm = prompts.ask(confirm);
    expect(sent).toHaveLength(3);
    // 内部 scope 标签绝不能混入发给网页的 IPC payload
    for (const item of sent) expect("scope" in item).toBe(false);
    const oldJoinId = sent[0]!.id;
    const oldInviteConfirmId = sent[1]!.id;
    const quitConfirmId = sent[2]!.id;

    // 模拟刷新（reset 将未回答的在途请求重新排队），再排一条邀请 join 和一条 update-check
    prompts.reset();
    const queuedJoin = prompts.ask(
      { kind: "join", url: "http://10.0.0.2:8787/#r2" },
      { scope: "invite" },
    );
    const queuedUpdate = prompts.ask({ kind: "update-check" });

    // 取消 invite 作用域：join + 回退 confirmRemote 全部记为 canceled，无关退出 confirm 与 update-check 不受影响
    expect(prompts.cancelScope("invite")).toBe(3);
    expect(await inflightJoin).toEqual({ handled: true, result: "canceled" });
    expect(await inflightInviteConfirm).toEqual({ handled: true, result: "canceled" });
    expect(await queuedJoin).toEqual({ handled: true, result: "canceled" });
    expect(await settled(inflightQuitConfirm)).toBe("pending");
    expect(await settled(queuedUpdate)).toBe("pending");

    // 再次 reset 并就绪后，旧邀请 join 与旧邀请确认框都不会复活，只有无关退出 confirm 与 update-check 重新发出
    prompts.reset();
    pageUp(prompts);
    expect(sent.slice(3).map((item) => item.kind)).toEqual(["confirm", "update-check"]);
    expect(sent[3]!.id).toBe(quitConfirmId);

    // 旧邀请迟到的 unsupported / confirmed 回答一律忽略
    prompts.answer({ id: oldJoinId, result: "unsupported" });
    prompts.answer({ id: oldInviteConfirmId, result: "confirmed" });
    prompts.answer({ id: quitConfirmId, result: "confirmed" });
    prompts.answer({ id: sent[4]!.id, result: "started" });
    expect(await inflightQuitConfirm).toEqual({ handled: true, result: "confirmed" });
    expect(await queuedUpdate).toEqual({ handled: true, result: "started" });
  });

  it("cancelScope / dispose / fail 仅对仍在途的请求按 id 发出定向撤销，不撤销未发排队项、无关确认和 reset", async () => {
    const { prompts, sent, canceled } = setup();
    pageUp(prompts);

    // 1) 在途邀请确认 + 无关退出确认；reset 不触发撤销，新页重显后取消 invite 只撤销邀请确认 id
    const inviteConfirm = prompts.ask(confirm, { scope: "invite" });
    const quitConfirm = prompts.ask(confirm);
    expect(sent).toHaveLength(2);
    const inviteId = sent[0]!.id;
    const quitId = sent[1]!.id;

    prompts.reset();
    expect(canceled).toEqual([]);
    const queuedInvite = prompts.ask(
      { kind: "join", url: "http://10.0.0.9:8787/#queued" },
      { scope: "invite" },
    );
    // 排队中的邀请还没发给网页，取消它不发多余的 cancel(id)
    expect(prompts.cancelScope("invite")).toBe(2);
    expect(canceled).toEqual([]);
    expect(await inviteConfirm).toEqual({ handled: true, result: "canceled" });
    expect(await queuedInvite).toEqual({ handled: true, result: "canceled" });

    // 重新就绪后只有无关退出确认重显，再挂一条在途邀请确认并撤销 invite
    pageUp(prompts);
    const activeInvite = prompts.ask(confirm, { scope: "invite" });
    const activeInviteId = sent.at(-1)!.id;
    expect(prompts.cancelScope("invite")).toBe(1);
    expect(canceled).toEqual([activeInviteId]);
    expect(await activeInvite).toEqual({ handled: true, result: "canceled" });
    // 无关退出确认未被撤销
    expect(await settled(quitConfirm)).toBe("pending");

    // 2) fail() 退回系统框时，通知页面关闭仍在途的退出确认，避免出错页下留残框
    prompts.fail();
    expect(canceled).toEqual([activeInviteId, quitId]);
    expect(await quitConfirm).toEqual({ handled: false });

    // 3) dispose() 通知页面关闭在途弹窗，不撤销仅在队列中的请求
    prompts.reset();
    pageUp(prompts);
    const beforeQuit = prompts.ask(confirm);
    const beforeQuitId = sent.at(-1)!.id;
    prompts.dispose();
    expect(canceled).toEqual([activeInviteId, quitId, beforeQuitId]);
    expect(await beforeQuit).toEqual({ handled: true, result: "canceled" });
    expect(inviteId).not.toBe(quitId);
  });
});

describe("main.ts 里的系统对话框", () => {
  const main = readFileSync(path.join(import.meta.dirname, "main.ts"), "utf8");
  /** 每处调用在 runApp 里的哪个函数（缩进两格的函数声明，或 `const x = (` 开头的箭头函数） */
  const callers = (pattern: RegExp) =>
    [...main.matchAll(pattern)].map((match) => {
      const before = main.slice(0, match.index);
      const declarations = [
        ...before.matchAll(/^ {2}(?:async\s+)?function\s+(\w+)|^ {2}const\s+(\w+)\s*=\s*\(/gm),
      ];
      const last = declarations.at(-1);
      return last?.[1] ?? last?.[2];
    });

  it("只在网页里问不了时才弹：确认放在专门的退回函数里", () => {
    expect(callers(/dialog\.showMessageBox\(/g).sort()).toEqual([
      "confirmInDialog",
      "confirmInDialog",
      "confirmRemoteInDialog",
      "confirmRemoteInDialog",
      "showUpdateBox",
      "showUpdateBox",
    ]);
    // 退出前、开机自启的确认先交给网页，网页问不了才退回系统对话框
    expect([...new Set(callers(/\bconfirmInDialog\(/g))]).toEqual(["askConfirm"]);
    // 更新相关的系统对话框只给老网页的「重启以更新」和「检查新版本…」的退回路径用
    expect([...new Set(callers(/\bshowUpdateBox\(/g))].sort()).toEqual([
      "checkUpdatesInDialogs",
      "confirmRestart",
    ]);
    expect([...new Set(callers(/\bconfirmRemoteInDialog\(/g))]).toEqual(["confirmRemote"]);
    expect([...new Set(callers(/\bcheckUpdatesInDialogs\(/g))]).toEqual(["checkUpdatesNow"]);
  });

  it("不用 showErrorBox，远程窗口连不上也不弹框", () => {
    expect(main).not.toMatch(/showErrorBox/);
    expect(main).not.toMatch(/dialog\.showMessageBoxSync/);
  });
});
