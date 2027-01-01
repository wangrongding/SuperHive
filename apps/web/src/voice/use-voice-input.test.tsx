// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VoiceModelStatus } from "@superhive/protocol";
import { storedVoiceHotwordsKey } from "../app-storage";
import { openMic } from "./mic";
import { useVoiceInput } from "./use-voice-input";
import { voiceModel } from "./voice-api";
import { voiceEngine } from "./voice-engine";
import { setVoiceHotwordsRaw } from "./voice-hotwords-preference";

vi.mock("./mic", () => ({
  SILENCE: 0.01,
  openMic: vi.fn(() => ({ opened: Promise.resolve(), close: vi.fn() })),
}));

vi.mock("./voice-api", () => ({
  VoiceDisabledError: class VoiceDisabledError extends Error {},
  voiceModel: vi.fn(async (): Promise<VoiceModelStatus> => ({
    state: "ready",
    asr: "a.tzf",
    vad: "v.onnx",
  })),
  voiceFileUrl: (_base: string, file: string) => file,
}));

vi.mock("./voice-engine", () => ({
  voiceEngine: {
    start: vi.fn(() => ({ push: vi.fn(), finish: vi.fn(), cancel: vi.fn() })),
  },
}));

describe("useVoiceInput", () => {
  beforeEach(() => {
    localStorage.removeItem(storedVoiceHotwordsKey);
    vi.stubGlobal("isSecureContext", true);
    vi.stubGlobal("AudioWorkletNode", class {});
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: vi.fn() },
    });
    vi.mocked(voiceEngine.start).mockClear();
    vi.mocked(openMic).mockClear();
    vi.mocked(voiceModel).mockClear();
  });

  afterEach(() => {
    localStorage.removeItem(storedVoiceHotwordsKey);
    vi.unstubAllGlobals();
  });

  it("换了草稿、藏到后面、页面关掉都停下；只是重画不停", () => {
    const options = {
      token: "t",
      place: "rd:build",
      active: true,
      hotwords: () => ({ names: [], messages: [] }),
      insert: () => true,
    };
    const { result, rerender, unmount } = renderHook((props) => useVoiceInput(props), {
      initialProps: options,
    });
    const cancel = vi.spyOn(result.current, "cancel");
    rerender({ ...options, insert: () => true });
    expect(cancel).not.toHaveBeenCalled();
    rerender({ ...options, place: "rd:other" });
    expect(cancel).toHaveBeenCalledTimes(1);
    rerender({ ...options, place: "rd:other", active: false });
    expect(cancel).toHaveBeenCalledTimes(2);
    unmount();
    expect(cancel).toHaveBeenCalledTimes(3);
  });

  it("开麦时实时读取本机自定义热词并按三级上下文传给识别线程", async () => {
    setVoiceHotwordsRaw("多维表格\nClaude Code");
    const { result } = renderHook(() =>
      useVoiceInput({
        token: "t",
        place: "rd:build",
        active: true,
        hotwords: () => ({
          names: ["build", "codex2"],
          messages: ["升级 Tiptap", "Tiptap 好了"],
        }),
        insert: () => true,
      }),
    );

    await act(async () => {
      result.current.toggle();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(voiceEngine.start).toHaveBeenCalledTimes(1);
    const first = vi.mocked(voiceEngine.start).mock.calls[0]![0];
    expect(first.hotwords.title).toBe("多维表格 , Claude Code");
    expect(first.hotwords.caption).toBe("build , codex2 , Tiptap");
    expect(first.hotwords.description).toContain("SuperHive");
    expect(first.hotwords.description).not.toContain("Claude");

    // 停麦后修改自定义热词，下次开麦立即生效
    act(() => {
      result.current.cancel();
      setVoiceHotwordsRaw("Antigravity");
    });

    await act(async () => {
      result.current.toggle();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(voiceEngine.start).toHaveBeenCalledTimes(2);
    const second = vi.mocked(voiceEngine.start).mock.calls[1]![0];
    expect(second.hotwords.title).toBe("Antigravity");
  });
});
