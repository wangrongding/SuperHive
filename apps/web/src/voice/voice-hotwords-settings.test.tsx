// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { storedVoiceHotwordsKey } from "../app-storage";
import { setLocalePreference } from "../i18n";
import { hoverTooltip } from "../test-hover";
import { VoiceHotwordsSetting } from "./voice-hotwords-settings";
import { VOICE_HOTWORD_LIMIT } from "./voice-hotwords";
import { setVoiceHotwordsRaw, storedVoiceHotwordsRaw } from "./voice-hotwords-preference";

beforeEach(() => {
  localStorage.removeItem(storedVoiceHotwordsKey);
  setVoiceHotwordsRaw("");
  setLocalePreference("zh-CN");
});

afterEach(() => {
  vi.restoreAllMocks();
  cleanup();
  localStorage.removeItem(storedVoiceHotwordsKey);
  setVoiceHotwordsRaw("");
  setLocalePreference("zh-CN");
});

describe("VoiceHotwordsSetting", () => {
  it("空状态显示默认说明、无清空按钮，输入单双词后即时保存并按唯一候选位显示", async () => {
    render(<VoiceHotwordsSetting />);
    const input = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "语音输入热词" });
    expect(input.value).toBe("");
    expect(screen.queryByRole("button", { name: "清空" })).toBeNull();
    expect(
      screen.getByText("未填写时自动使用房间上下文与常用开发词；仅 3 字及以上词条生效。"),
    ).toBeTruthy();

    fireEvent.change(input, { target: { value: "SuperHive\n多维表格，Claude Code" } });
    expect(localStorage.getItem(storedVoiceHotwordsKey)).toBe("SuperHive\n多维表格，Claude Code");
    // SuperHive(1) + 多维表格(1) + Claude Code(3) = 5 位
    expect(screen.getByText(`已生效 3 条（占 5 / ${VOICE_HOTWORD_LIMIT} 位）`)).toBeTruthy();
    expect(screen.getByRole("button", { name: "清空" })).toBeTruthy();

    const tip = await hoverTooltip(
      screen.getByText(`已生效 3 条（占 5 / ${VOICE_HOTWORD_LIMIT} 位）`),
    );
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

  it("区分提示过短词条、超 2 词条目、含不支持符号词条以及单词/双词超限", () => {
    render(<VoiceHotwordsSetting />);
    const input = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "语音输入热词" });

    fireEvent.change(input, { target: { value: "SuperHive, PR, AI 编程助手" } });
    expect(screen.getByText(`已生效 1 / ${VOICE_HOTWORD_LIMIT} 条`)).toBeTruthy();
    expect(
      screen.getByText("已跳过 2 条（需至少 3 字，当前模型不支持）：PR, AI 编程助手"),
    ).toBeTruthy();

    fireEvent.change(input, { target: { value: "Claude 4 Opus" } });
    expect(screen.getByText(`已生效 0 / ${VOICE_HOTWORD_LIMIT} 条`)).toBeTruthy();
    expect(
      screen.getByText(
        "已跳过 1 条（每条最多 2 个空格分词，多词请用换行或逗号隔开）：Claude 4 Opus",
      ),
    ).toBeTruthy();

    fireEvent.change(input, { target: { value: "Next.js Router, my_var, React 19" } });
    expect(screen.getByText(`已生效 0 / ${VOICE_HOTWORD_LIMIT} 条`)).toBeTruthy();
    expect(
      screen.getByText(
        "已跳过 3 条（每条 1–2 词、每词 3–32 字，不含 _ / . 等符号且数字不超过 2 位）：Next.js Router, my_var, React 19",
      ),
    ).toBeTruthy();

    // 11 条双词专名：前 10 条占 30 位，第 11 条需 3 位超出 32 位上限
    const pairs = Array.from(
      { length: 11 },
      (_, i) => `Alpha${String.fromCharCode(65 + i)} Beta${String.fromCharCode(65 + i)}`,
    );
    fireEvent.change(input, { target: { value: pairs.join("\n") } });
    expect(screen.getByText(`已生效 10 条（占 30 / ${VOICE_HOTWORD_LIMIT} 位）`)).toBeTruthy();
    expect(
      screen.getByText("超出 32 个热词位（双词专名占 2–3 位），以下 1 条未生效：AlphaK BetaK"),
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

  it("localStorage 写入抛 QuotaExceededError 时保留内存值，不被旧存储遮蔽", () => {
    localStorage.setItem(storedVoiceHotwordsKey, "OldTerm");
    render(<VoiceHotwordsSetting />);
    const input = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "语音输入热词" });
    expect(input.value).toBe("OldTerm");

    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });

    fireEvent.change(input, { target: { value: "NewTerm" } });
    expect(input.value).toBe("NewTerm");
    expect(storedVoiceHotwordsRaw()).toBe("NewTerm");
  });

  it("跨标签页 storage 事件同步更新，英文界面单复数与双词热词位正确", () => {
    setLocalePreference("en");
    render(<VoiceHotwordsSetting />);
    const input = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "Voice input hotwords",
    });

    act(() => {
      localStorage.setItem(storedVoiceHotwordsKey, "Claude Code, PR");
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: storedVoiceHotwordsKey,
          newValue: "Claude Code, PR",
        }),
      );
    });

    expect(input.value).toBe("Claude Code, PR");
    expect(screen.getByText(`Active: 1 (3 / ${VOICE_HOTWORD_LIMIT} slots)`)).toBeTruthy();
    expect(
      screen.getByText(
        "Skipped 1 term (must be at least 3 characters, not supported by the current model): PR",
      ),
    ).toBeTruthy();

    fireEvent.change(input, { target: { value: "PR, rd" } });
    expect(
      screen.getByText(
        "Skipped 2 terms (must be at least 3 characters, not supported by the current model): PR, rd",
      ),
    ).toBeTruthy();
  });
});
