// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { storedVoiceHotwordsKey } from "../app-storage";
import { setLocalePreference } from "../i18n";
import { hoverTooltip } from "../test-hover";
import { VoiceHotwordsSetting } from "./voice-hotwords-settings";
import { VOICE_HOTWORD_LIMIT } from "./voice-hotwords";

beforeEach(() => {
  localStorage.removeItem(storedVoiceHotwordsKey);
  setLocalePreference("zh-CN");
});

afterEach(() => {
  cleanup();
  localStorage.removeItem(storedVoiceHotwordsKey);
  setLocalePreference("zh-CN");
});

describe("VoiceHotwordsSetting", () => {
  it("空状态显示默认说明、无清空按钮，输入后即时保存并更新生效计数", async () => {
    render(<VoiceHotwordsSetting />);
    const input = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "语音输入热词" });
    expect(input.value).toBe("");
    expect(screen.queryByRole("button", { name: "清空" })).toBeNull();
    expect(
      screen.getByText("未填写时自动使用房间上下文与常用开发词；仅 3 字及以上词条生效。"),
    ).toBeTruthy();

    fireEvent.change(input, { target: { value: "SuperHive\n多维表格，Claude Code" } });
    expect(localStorage.getItem(storedVoiceHotwordsKey)).toBe("SuperHive\n多维表格，Claude Code");
    expect(screen.getByText(`已生效 3 / ${VOICE_HOTWORD_LIMIT} 条`)).toBeTruthy();
    expect(screen.getByRole("button", { name: "清空" })).toBeTruthy();

    const tip = await hoverTooltip(screen.getByText(`已生效 3 / ${VOICE_HOTWORD_LIMIT} 条`));
    expect(tip).toContain("自定义热词权重最高");
  });

  it("点清空时移除本地存储、隐藏按钮并将焦点放回输入框", () => {
    localStorage.setItem(storedVoiceHotwordsKey, "SuperHive");
    render(<VoiceHotwordsSetting />);
    const input = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "语音输入热词" });
    const clearButton = screen.getByRole("button", { name: "清空" });

    fireEvent.click(clearButton);
    expect(input.value).toBe("");
    expect(localStorage.getItem(storedVoiceHotwordsKey)).toBeNull();
    expect(screen.queryByRole("button", { name: "清空" })).toBeNull();
    expect(document.activeElement).toBe(input);
  });

  it("区分提示过短词条、含不支持符号词条和超出 32 条上限的词条", () => {
    render(<VoiceHotwordsSetting />);
    const input = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "语音输入热词" });

    fireEvent.change(input, { target: { value: "SuperHive, PR, 飞书" } });
    expect(screen.getByText(`已生效 1 / ${VOICE_HOTWORD_LIMIT} 条`)).toBeTruthy();
    expect(screen.getByText("已跳过 2 条（少于 3 字，当前模型不支持）：PR, 飞书")).toBeTruthy();

    fireEvent.change(input, { target: { value: "Next.js, my_var, gpt2026" } });
    expect(screen.getByText(`已生效 0 / ${VOICE_HOTWORD_LIMIT} 条`)).toBeTruthy();
    expect(
      screen.getByText(
        "已跳过 3 条（需 3–32 字，不含 _ / . 等符号且数字不超过 2 位）：Next.js, my_var, gpt2026",
      ),
    ).toBeTruthy();

    const many = Array.from(
      { length: 38 },
      (_, i) => `Term${"abcdefghij"[i % 10]}${"klmnop"[Math.floor(i / 10)]}`,
    );
    fireEvent.change(input, { target: { value: many.join("\n") } });
    expect(
      screen.getByText(`已生效 ${VOICE_HOTWORD_LIMIT} / ${VOICE_HOTWORD_LIMIT} 条`),
    ).toBeTruthy();
    const overflow = screen.getByText(/超出 32 条上限，以下 6 条未生效：/);
    expect(overflow.textContent).toContain("…");
  });

  it("跨标签页 storage 事件同步更新，英文界面单复数正确", () => {
    setLocalePreference("en");
    render(<VoiceHotwordsSetting />);
    const input = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "Voice input hotwords",
    });

    act(() => {
      localStorage.setItem(storedVoiceHotwordsKey, "SuperHive, PR");
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: storedVoiceHotwordsKey,
          newValue: "SuperHive, PR",
        }),
      );
    });

    expect(input.value).toBe("SuperHive, PR");
    expect(screen.getByText(`Active: 1 / ${VOICE_HOTWORD_LIMIT}`)).toBeTruthy();
    expect(
      screen.getByText(
        "Skipped 1 term (under 3 characters, not supported by the current model): PR",
      ),
    ).toBeTruthy();

    fireEvent.change(input, { target: { value: "PR, rd" } });
    expect(
      screen.getByText(
        "Skipped 2 terms (under 3 characters, not supported by the current model): PR, rd",
      ),
    ).toBeTruthy();
  });
});
