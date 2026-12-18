// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ModelSourcePanel } from "./model-source";
import type { ModelSourceTool, ModelSource, ModelProbe } from "@superhive/protocol";
afterEach(cleanup);
const empty = { revision: "0", enabled: false, items: [] };
const saved = {
  revision: "1",
  enabled: true,
  items: [
    {
      id: "example",
      name: "Example",
      url: "https://example.test",
      models: ["one"],
      hasKey: true,
      responses: false,
      context: 8192,
      output: 512,
    },
  ],
};
const mock = (source: ModelSource = empty) =>
  vi.fn(async (): Promise<ModelSource | ModelProbe> => source);
const click = (label: string) => fireEvent.click(screen.getByText(label));
const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement;
const fill = (label: string, value: string) =>
  fireEvent.change(field(label), { target: { value } });
async function open(tool: ModelSourceTool, api = mock()) {
  render(<ModelSourcePanel tool={tool} api={api} />);
  fireEvent.click(await screen.findByRole("radio", { name: "自定义服务商" }));
  return api;
}
it.each([
  ["codex", "https://api.openai.com/v1"],
  ["claude", "https://api.anthropic.com"],
  ["gemini", "https://generativelanguage.googleapis.com"],
  ...["dsh", "agy", "copilot", "opencode"].map((tool) => [tool, "https://api.deepseek.com/v1"]),
] as [ModelSourceTool, string][])(
  "prefills %s and clears the key and models on a preset switch",
  async (tool, url) => {
    const api = await open(tool);
    expect(field("接口地址").value).toBe(url);
    fill("API Key", "fixture");
    click("自定义");
    for (const label of ["接口地址", "API Key", "模型 ID", "服务商名称"])
      expect(field(label).value).toBe("");
    expect(api).toHaveBeenCalledTimes(1);
  },
);
it("keeps probe separate from saving and invalidates suggestions on address change", async () => {
  const api = await open("dsh");
  fill("API Key", "fixture");
  fill("模型 ID", "");
  api.mockResolvedValueOnce({ available: ["demo"], reachable: true, status: 200 });
  click("测试连接");
  await screen.findByText(/尚未验证推理/);
  expect(api).toHaveBeenLastCalledWith(
    "dsh",
    expect.objectContaining({ action: "probe", models: [] }),
  );
  expect(field("模型 ID").list?.options[0]?.value).toBe("demo");
  fill("接口地址", "https://example.test");
  expect(field("API Key").value).toBe("");
  expect(field("模型 ID").list?.options.length).toBe(0);
  expect(screen.queryByText(/尚未验证推理/)).toBeNull();
  click("测试连接");
  expect(screen.getByRole("alert").textContent).toMatch(/密钥/);
  expect(api).toHaveBeenCalledTimes(2);
});
it("supports keyless localhost, advanced limits and model list input", async () => {
  const api = await open("dsh");
  click("本地模型");
  expect(field("API Key").disabled).toBe(true);
  fill("模型 ID", "one，two");
  fill("上下文长度", "512");
  click("保存并启用");
  expect(screen.getByRole("alert").textContent).toMatch(/上下文/);
  fill("最大输出", "128");
  api.mockResolvedValueOnce(saved);
  click("保存并启用");
  await screen.findByText("编辑");
  expect(api).toHaveBeenLastCalledWith(
    "dsh",
    expect.objectContaining({
      action: "save",
      noKey: true,
      key: "",
      output: 128,
      context: 512,
      models: ["one", "two"],
    }),
  );
});
it("shows HTTP failure, cancels edits and requires confirmation before removing a provider", async () => {
  const api = await open("codex", mock(saved));
  click("编辑");
  api.mockResolvedValueOnce({ reachable: false, status: 401, available: [] });
  click("测试连接");
  await screen.findByText(/HTTP 401/);
  click("取消");
  click("编辑");
  click("移除");
  expect(api).toHaveBeenCalledTimes(2);
  api.mockResolvedValueOnce(empty);
  click("确认移除");
  await screen.findByText(/已移除/);
  expect(api).toHaveBeenLastCalledWith("codex", { action: "remove", id: "example", revision: "1" });
});
it("switches back without deleting the saved profile", async () => {
  const api = await open("codex", mock(saved));
  click("使用本地配置");
  api.mockResolvedValueOnce({ ...saved, enabled: false });
  click("恢复本地配置");
  await screen.findByText("重启对应的 Agent 后生效。");
  expect(api).toHaveBeenLastCalledWith("codex", { action: "disable", revision: "1" });
  click("自定义服务商");
  expect(screen.getByText("启用已保存的配置")).toBeTruthy();
});
it("keeps an edited secret out of the next draft and preserves an empty key on an unchanged edit", async () => {
  const api = await open("dsh", mock(saved));
  click("编辑");
  fill("API Key", "temporary");
  click("取消");
  click("编辑");
  expect(field("API Key").value).toBe("");
  fill("模型 ID", "updated");
  click("保存并启用");
  await screen.findByText(/已保存。重启/);
  expect(api).toHaveBeenLastCalledWith(
    "dsh",
    expect.objectContaining({ action: "save", id: "example", key: "", models: ["updated"] }),
  );
});
