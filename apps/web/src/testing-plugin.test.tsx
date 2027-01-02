// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { PluginClientError } from "@superhive/protocol";
import { TestingPanel } from "./testing-plugin";

const api = vi.hoisted(() => ({
  events: {
    on: vi.fn(() => () => {}),
    subscribe: vi
      .fn<(listener: (change: { type: "resync" }) => void) => Promise<() => void>>()
      .mockResolvedValue(() => {}),
  },
  context: { get: vi.fn() },
  room: { members: vi.fn() },
  records: { list: vi.fn(), history: vi.fn(), get: vi.fn() },
  actions: { run: vi.fn() },
}));
vi.mock("@superhive/protocol", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@superhive/protocol")>()),
  createPluginClient: () => api,
}));
const issue = {
  id: "1234-issue",
  data: { title: "Example", status: "review", assignee: "a" },
  version: 2,
  actor: { name: "Admin" },
  action: "fix",
  updatedAt: "2026-01-01T00:00:00.000Z",
};
const tags = Array.from({ length: 25 }, (_, index) => ({
  id: "tag-" + index,
  data: { name: "Tag " + index },
}));
async function renderPanel(operations: string[], labelCount = 0) {
  const labels = tags.slice(0, labelCount);
  const row = { ...issue, data: { ...issue.data, labels: labels.map((item) => item.id) } };
  api.context.get.mockResolvedValue({
    roomId: "r",
    theme: "light",
    locale: "zh-CN",
    viewer: "owner",
    memberId: "a",
    operations,
  });
  api.room.members.mockResolvedValue([{ id: "a", name: "Lee", status: "online", type: "human" }]);
  api.records.get.mockResolvedValue({ record: row });
  api.records.history.mockResolvedValue({ records: [issue], nextCursor: null });
  api.records.list.mockImplementation(async ({ resource }) => ({
    records: resource === "issues" ? [row] : labels,
    nextCursor: null,
  }));
  render(<TestingPanel />);
  await screen.findByText("Example");
}
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});
it.each(["登记问题", "编辑"])("restores the %s button after Escape and Cancel", async (label) => {
  await renderPanel(["read", "create", "update"]);
  if (label === "编辑") fireEvent.click(screen.getByText("Example"));
  const trigger = () => screen.getByRole("button", { name: label });
  for (const escape of [true, false]) {
    fireEvent.click(trigger());
    const field = screen.getByRole("textbox", { name: "问题标题" });
    expect(document.activeElement).toBe(field);
    if (escape) fireEvent.keyDown(field, { key: "Escape" });
    else {
      const cancel = screen.getByRole("button", { name: "取消" });
      cancel.focus();
      fireEvent.click(cancel);
    }
    expect(document.activeElement).toBe(trigger());
  }
});
it.each([true, false])(
  "dismisses on blur only within a frame (embedded=%s) without refocusing",
  async (embedded) => {
    if (embedded) vi.stubGlobal("parent", {});
    await renderPanel(["read"]);
    const filter = screen.getByRole("combobox", { name: /状态/ });
    fireEvent.click(filter);
    expect(screen.getByRole("listbox")).toBeTruthy();
    const active = document.activeElement;
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(screen.queryByRole("listbox") === null).toBe(embedded);
    expect(document.activeElement).toBe(active);
  },
);
it("renders authorized records but no write controls for a viewer", async () => {
  await renderPanel(["read"]);
  expect(screen.getByText("只读")).toBeTruthy();
  fireEvent.click(screen.getByText("Example"));
  await screen.findByText("处理记录");
  expect(screen.queryByRole("button", { name: "编辑" })).toBeNull();
  expect(screen.queryByRole("button", { name: "退回" })).toBeNull();
  expect(screen.queryByRole("button", { name: "删除问题" })).toBeNull();
  expect(api.actions.run).not.toHaveBeenCalled();
});
it("requires a reason, preserves it on disconnect, and retries with the same id", async () => {
  await renderPanel(["read", "update"]);
  fireEvent.click(screen.getByText("Example"));
  const send = () => fireEvent.click(screen.getByRole("button", { name: "退回" }));
  send();
  const note = screen.getByRole("textbox", { name: "处理说明" });
  expect(document.activeElement).toBe(note);
  expect(note.getAttribute("aria-invalid")).toBe("true");
  expect(api.actions.run).not.toHaveBeenCalled();
  fireEvent.change(note, { target: { value: "Still broken" } });
  api.actions.run
    .mockRejectedValueOnce(new PluginClientError("DISCONNECTED", "Lost"))
    .mockResolvedValueOnce({
      record: { ...issue, version: 3, data: { ...issue.data, status: "returned" } },
    });
  send();
  await screen.findByText("连接中断，请重试。");
  expect((note as HTMLTextAreaElement).value).toBe("Still broken");
  send();
  await screen.findByRole("button", { name: "提交回归" });
  expect(api.actions.run.mock.calls[0]![0]).toMatchObject({
    id: issue.id,
    action: "return",
    expectedVersion: 2,
    note: "Still broken",
    clientMessageId: expect.any(String),
  });
  expect(api.actions.run.mock.calls[1]).toEqual(api.actions.run.mock.calls[0]);
});
it("refreshes on reconnect but preserves a conflicting edit without allowing a stale write", async () => {
  await renderPanel(["read", "update"]);
  fireEvent.click(screen.getByText("Example"));
  fireEvent.click(screen.getByRole("button", { name: "编辑" }));
  const field = screen.getByRole("textbox", { name: "问题标题" }) as HTMLInputElement;
  fireEvent.change(field, { target: { value: "My draft" } });
  api.records.get.mockResolvedValue({ record: { ...issue, version: 3 } });
  const notify = api.events.subscribe.mock.calls[0]![0];
  act(() => notify({ type: "resync" }));
  await waitFor(() =>
    expect(screen.getByText("其他成员已修改，请取消后核对最新版本。")).toBeTruthy(),
  );
  expect(field.value).toBe("My draft");
  expect(screen.queryByRole("button", { name: "保存" })).toBeNull();
  expect(api.actions.run).not.toHaveBeenCalled();
});

function button(name: string) {
  return screen.getByRole("button", { name });
}
function textbox(name: string) {
  return screen.getByRole("textbox", { name }) as HTMLInputElement | HTMLTextAreaElement;
}
it("Enter adds only a label, ignores IME and key repeats, and keeps the issue unpublished", async () => {
  const user = userEvent.setup();
  await renderPanel(["read", "create"]);
  await user.click(button("登记问题"));
  await user.type(textbox("问题标题"), "Rotation");
  const field = textbox("新标签");
  await user.type(field, "Touch");
  for (const extra of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }])
    fireEvent.keyDown(field, { key: "Enter", ...extra });
  expect(api.actions.run).not.toHaveBeenCalled();
  await user.click(button("登记问题"));
  expect(document.activeElement).toBe(field);
  expect(screen.getByRole("alert").textContent).toContain("请先添加或清空新标签");
  expect(api.actions.run).not.toHaveBeenCalled();
  const tag = { id: "touch", data: { name: "Touch" } };
  api.actions.run.mockResolvedValueOnce({ record: tag });
  api.records.list.mockImplementation(async ({ resource }) => ({
    records: resource === "issues" ? [issue] : [tag],
    nextCursor: null,
  }));
  await user.keyboard("{Enter}");
  await screen.findByRole("button", { name: "移除 Touch" });
  await user.type(field, " Touch {Enter}");
  expect(field.value).toBe("");
  expect(textbox("问题标题").value).toBe("Rotation");
  expect(api.actions.run).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ action: "create", resource: "labels", input: { name: "Touch" } }),
  );
  api.actions.run.mockResolvedValueOnce({ record: issue });
  await user.click(button("登记问题"));
  expect(api.actions.run).toHaveBeenLastCalledWith(
    expect.objectContaining({
      action: "report",
      resource: "issues",
      input: expect.objectContaining({ title: "Rotation", labels: ["touch"] }),
    }),
  );
});

it("keeps the new label on failure and reuses its request ID on retry", async () => {
  await renderPanel(["read", "create"]);
  fireEvent.click(button("登记问题"));
  const field = textbox("新标签");
  fireEvent.keyDown(field, { key: "Enter" });
  expect(screen.getByText("请输入标签名称。")).toBeTruthy();
  expect(api.actions.run).not.toHaveBeenCalled();
  fireEvent.change(field, { target: { value: "Offline" } });
  api.actions.run
    .mockRejectedValueOnce(new PluginClientError("DISCONNECTED", "offline"))
    .mockResolvedValueOnce({ record: tags[0] });
  fireEvent.keyDown(field, { key: "Enter" });
  await screen.findByText("连接中断，请重试。");
  expect(field.value).toBe("Offline");
  fireEvent.click(button("添加"));
  await waitFor(() => expect(field.value).toBe(""));
  expect(api.actions.run.mock.calls[1]).toEqual(api.actions.run.mock.calls[0]);
});

it.each(["问题标题", "复现步骤", "新标签", "处理说明"])(
  "protects %s on Escape and cancel",
  async (name) => {
    await renderPanel(["read", "create", "update"]);
    const detail = name === "处理说明";
    fireEvent.click(detail ? screen.getByText("Example") : button("登记问题"));
    const field = textbox(name);
    field.focus();
    fireEvent.change(field, { target: { value: "Keep me" } });
    fireEvent.keyDown(field, { key: "Escape", isComposing: true });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(field.isConnected).toBe(true);
    fireEvent.keyDown(field, { key: "Escape" });
    await screen.findByRole("alertdialog");
    expect(document.activeElement).toBe(button("继续编辑"));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(document.activeElement).toBe(field);
    expect(field.value).toBe("Keep me");
    fireEvent.click(button(detail ? "返回列表" : "取消"));
    await screen.findByRole("alertdialog");
    fireEvent.click(button("放弃修改"));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(field.isConnected).toBe(false);
    expect(api.actions.run).not.toHaveBeenCalled();
  },
);

it("keeps a pending note separate from edits and discards only the changed title", async () => {
  await renderPanel(["read", "update"]);
  fireEvent.click(screen.getByText("Example"));
  fireEvent.change(textbox("处理说明"), { target: { value: "Pending note" } });
  fireEvent.click(button("编辑"));
  fireEvent.change(textbox("问题标题"), { target: { value: "Draft title" } });
  fireEvent.click(button("取消"));
  fireEvent.click(await screen.findByRole("button", { name: "放弃修改" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(document.activeElement).toBe(button("编辑"));
  expect(textbox("处理说明").value).toBe("Pending note");
  expect(api.actions.run).not.toHaveBeenCalled();
  fireEvent.click(button("编辑"));
  api.actions.run.mockResolvedValueOnce({ record: { ...issue, version: 3 } });
  fireEvent.click(button("保存"));
  await screen.findByText("处理记录");
  expect(api.actions.run.mock.calls[0]![0]).not.toHaveProperty("note");
  expect(textbox("处理说明").value).toBe("Pending note");
  expect(button("退回")).toBeTruthy();
});

it("summarizes labels without losing the assignee and keeps all 24 visible on the issue", async () => {
  await renderPanel(["read", "update", "create"], 24);
  const row = screen.getByRole("button", { name: /Example/ });
  expect(row.textContent).toContain("Lee");
  expect(row.querySelectorAll(".issue-tag")).toHaveLength(2);
  expect(row.textContent).toContain("+22");
  fireEvent.click(row);
  expect(screen.getByRole("article").querySelectorAll(".issue-tag")).toHaveLength(24);
  fireEvent.click(button("编辑"));
  expect(screen.getByText("每条问题最多添加 24 个标签。")).toBeTruthy();
  expect(screen.queryByRole("textbox", { name: "新标签" })).toBeNull();
  fireEvent.click(button("移除 Tag 3"));
  expect(textbox("新标签")).toBeTruthy();
  fireEvent.click(button("取消"));
  fireEvent.click(await screen.findByRole("button", { name: "继续编辑" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(screen.queryByRole("button", { name: "移除 Tag 3" })).toBeNull();
});

it("a quick second click at the row location cannot pass the issue", async () => {
  await renderPanel(["read", "update"]);
  const click = { detail: 1, clientX: 130, clientY: 240 };
  fireEvent.click(screen.getByText("Example"), click);
  fireEvent.click(button("通过并关闭"), { ...click, detail: 2 });
  expect(api.actions.run).not.toHaveBeenCalled();
});

it("blocks row click-through before opening delete and accepts a deliberate click elsewhere", async () => {
  await renderPanel(["read", "update", "delete"]);
  const clickAt = (element: HTMLElement, x: number, time: number, detail = 1) => {
    const event = new MouseEvent("click", { bubbles: true, detail, clientX: x, clientY: 420 });
    Object.defineProperty(event, "timeStamp", { value: time });
    fireEvent(element, event);
  };
  clickAt(screen.getByText("Example"), 120, 1000);
  const remove = button("删除问题");
  // Replacing the row with the detail view can reset the browser's click count.
  clickAt(remove, 122, 1180);
  expect(screen.queryByRole("alertdialog")).toBeNull();
  clickAt(remove, 120, 1220, 2);
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(api.actions.run).not.toHaveBeenCalled();

  clickAt(remove, 80, 1260);
  clickAt(remove, 80, 1270, 2);
  expect(screen.getAllByRole("alertdialog")).toHaveLength(1);
  expect(document.activeElement).toBe(button("取消"));
  clickAt(button("删除"), 80, 1320, 2);
  expect(api.actions.run).not.toHaveBeenCalled();
  api.actions.run.mockResolvedValueOnce({ record: { ...issue, operation: "delete" } });
  clickAt(button("删除"), 80, 1960);
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(api.actions.run).toHaveBeenCalledTimes(1);
  expect(api.actions.run.mock.calls[0]![0]).toMatchObject({
    resource: "issues",
    action: "delete",
    id: issue.id,
    expectedVersion: issue.version,
  });
  expect(screen.queryByRole("button", { name: "返回列表" })).toBeNull();
});

it("can cancel and retry delete by keyboard without deleting a newer version or sending a draft", async () => {
  await renderPanel(["read", "update", "delete"]);
  const user = userEvent.setup();
  fireEvent.click(screen.getByText("Example"));
  fireEvent.change(textbox("处理说明"), { target: { value: "Not submitted" } });
  const remove = button("删除问题");
  remove.focus();
  await user.keyboard("{Enter}");
  await screen.findByRole("alertdialog");
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(document.activeElement).toBe(remove);
  expect(api.actions.run).not.toHaveBeenCalled();
  await user.keyboard("{Enter}");
  await screen.findByRole("alertdialog");
  api.records.get.mockResolvedValue({ record: { ...issue, version: 3 } });
  act(() => api.events.subscribe.mock.calls[0]![0]({ type: "resync" }));
  await screen.findByText(/· v3/);
  api.actions.run.mockRejectedValueOnce(new PluginClientError("CONFLICT", "Conflict"));
  await user.keyboard("{Tab}{Enter}");
  await screen.findByText("别人已改过这条问题。请核对最新记录，再重新编辑。");
  expect(api.actions.run).toHaveBeenCalledTimes(1);
  expect(api.actions.run.mock.calls[0]![0]).toEqual({
    resource: "issues",
    action: "delete",
    id: issue.id,
    expectedVersion: issue.version,
    clientMessageId: expect.any(String),
  });
  expect(textbox("处理说明").value).toBe("Not submitted");
});

it("returns to the back button if the issue disappears during delete confirmation", async () => {
  await renderPanel(["read", "delete"]);
  fireEvent.click(screen.getByText("Example"));
  const remove = button("删除问题");
  remove.focus();
  fireEvent.click(remove);
  const dialog = await screen.findByRole("alertdialog");
  api.records.get.mockRejectedValueOnce(new PluginClientError("NOT_FOUND", "Gone"));
  api.records.history.mockResolvedValue({
    records: [{ ...issue, version: 3, action: "delete" }, issue],
    nextCursor: null,
  });
  act(() => api.events.subscribe.mock.calls[0]![0]({ type: "resync" }));
  await screen.findByText("问题已删除。");
  expect(remove.isConnected).toBe(false);
  await screen.findByText("删除问题", { selector: "strong" });
  fireEvent.keyDown(dialog, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(document.activeElement).toBe(button("返回列表"));
  expect(api.actions.run).not.toHaveBeenCalled();
});

it("keeps focus on the status filter while clearing an empty search", async () => {
  await renderPanel(["read"]);
  api.records.list.mockImplementation(async ({ resource, filter }) => ({
    records: resource === "issues" && !filter.status ? [issue] : [],
    nextCursor: null,
  }));
  const status = screen.getByRole("combobox", { name: /状态/ });
  fireEvent.click(status);
  fireEvent.click(screen.getByRole("option", { name: "已关闭" }));
  await screen.findByText("没有符合条件的问题。");
  fireEvent.click(button("清除筛选"));
  await screen.findByText("Example");
  expect(document.activeElement).toBe(status);
});
