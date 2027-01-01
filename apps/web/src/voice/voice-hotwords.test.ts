import { describe, expect, it } from "vitest";
import {
  VOICE_HOTWORD_LIMIT,
  cleanTinyAsrToken,
  isTinyAsrTokenValid,
  parseCustomVoiceHotwords,
  voiceHotwords,
} from "./voice-hotwords";

const splitSlot = (slot: string) => (slot ? slot.split(" , ") : []);

describe("语音热词", () => {
  it("三级分配：自定义进 title、房间和成员进 caption、常用开发词进 description（且去掉无效的 2 字 PR）", () => {
    const context = voiceHotwords(
      ["build", "codex2", "rd-claude", "黄逸航", "小明", "rd"],
      [],
      ["Tiptap", "多维表格"],
    );
    const title = splitSlot(context.title);
    const caption = splitSlot(context.caption);
    const description = splitSlot(context.description);

    expect(title).toEqual(["Tiptap", "多维表格"]);
    expect(caption).toEqual(["build", "codex2", "rd-claude", "黄逸航"]);
    expect(caption).not.toContain("小明");
    expect(caption).not.toContain("rd");
    expect(description).toEqual(
      expect.arrayContaining([
        "SuperHive",
        "Claude",
        "Codex",
        "Gemini",
        "Copilot",
        "Grok",
        "README",
      ]),
    );
    expect(description).not.toContain("PR");
  });

  it("自动名额过滤掉 TinyASR 不支持的符号与多位数字，不浪费名额", () => {
    const context = voiceHotwords(
      ["SuperHive 开发", "my_bot", "agent1234", "rd-agy2"],
      ["核对 sha256 和 base64 与 PlayWright", "再核对 sha256 和 base64 与 PlayWright"],
    );
    const caption = splitSlot(context.caption);
    expect(caption).toEqual(
      expect.arrayContaining(["SuperHive", "rd-agy2", "base64", "PlayWright"]),
    );
    expect(caption).not.toContain("开发");
    expect(caption).not.toContain("my_bot");
    expect(caption).not.toContain("agent1234");
    expect(caption).not.toContain("sha256");
    // SuperHive 已进 caption，不重复出现在 description
    expect(splitSlot(context.description)).not.toContain("SuperHive");
  });

  it("消息里跨多条反复出现的英文词才进 caption；网址、路径、同一条里的大小写刷屏不算", () => {
    const context = voiceHotwords(
      [],
      [
        "看 Tiptap 的文档 https://example.com/secret-token",
        "Tiptap 升级了，改 apps/web/src/composer.tsx",
        "Spam spam SPAM spam",
        "又是 https://example.com/secret-token 和 apps/web/src/composer.tsx",
      ],
    );
    const caption = splitSlot(context.caption);
    expect(caption).toContain("Tiptap");
    for (const word of ["Spam", "spam", "SPAM", "secret-token", "example", "composer", "https"]) {
      expect(caption).not.toContain(word);
    }
  });

  it("自定义热词支持多分隔符、3 字及以上中文与双词专名，并准确识别跳过与超限词条", () => {
    const parsed = parseCustomVoiceHotwords(
      "SuperHive，多维表格、Claude   Code; @rd-claude\nPR, 飞书, UI 设计\nNext.js, my_var, gpt2026\nsuperhive",
    );
    expect(parsed.active).toEqual(["SuperHive", "多维表格", "Claude Code", "rd-claude"]);
    // SuperHive(1) + 多维表格(1) + Claude Code(2词+1双词=3) + rd-claude(1) = 6
    expect(parsed.estimatedSlots).toBe(6);
    expect(parsed.overflow).toEqual([]);
    expect(parsed.skipped).toEqual([
      { text: "PR", reason: "too-short" },
      { text: "飞书", reason: "too-short" },
      { text: "UI 设计", reason: "too-short" },
      { text: "Next.js", reason: "unsupported" },
      { text: "my_var", reason: "unsupported" },
      { text: "gpt2026", reason: "unsupported" },
    ]);
  });

  it("自定义热词永不被房间高频词和常用词挤掉，且三级合计不超过 32 个槽位", () => {
    const many = Array.from(
      { length: 60 },
      (_, i) => `Word${"abcdefghij"[i % 10]}${"klmnop"[i % 6]}`,
    );
    const context = voiceHotwords(
      ["readme"],
      [many.join(" "), many.join(" ")],
      "TinyASR\nClaude Code",
    );
    const title = splitSlot(context.title);
    const caption = splitSlot(context.caption);
    const description = splitSlot(context.description);

    expect(title).toEqual(["TinyASR", "Claude Code"]);
    // title 占 1 + 3 = 4 个估算候选位，caption 最多填 28 个，description 为空
    expect(caption).toHaveLength(VOICE_HOTWORD_LIMIT - 4);
    expect(description).toEqual([]);
    // 全局去重（不区分大小写）
    const allTokens = [
      ...title.flatMap((entry) => entry.split(" ")),
      ...caption,
      ...description,
    ].map((word) => word.toLowerCase());
    expect(new Set(allTokens).size).toBe(allTokens.length);
  });

  it("无自定义热词时，三级合计最多 32 个且全局不重复", () => {
    const many = Array.from(
      { length: 60 },
      (_, i) => `Word${"abcdefghij"[i % 10]}${"klmnop"[i % 6]}`,
    );
    const context = voiceHotwords(["readme"], [many.join(" "), many.join(" ")]);
    const combined = [
      ...splitSlot(context.title),
      ...splitSlot(context.caption),
      ...splitSlot(context.description),
    ];
    expect(context.title).toBe("");
    expect(combined).toHaveLength(VOICE_HOTWORD_LIMIT);
    expect(new Set(combined.map((word) => word.toLowerCase())).size).toBe(VOICE_HOTWORD_LIMIT);
  });

  it("超过 32 条自定义热词时，前 32 条进 title，超出部分记入 overflow 且不再填充自动热词", () => {
    const custom = Array.from(
      { length: 35 },
      (_, i) => `Term${"abcdefghij"[i % 10]}${"klmnop"[Math.floor(i / 10)]}`,
    );
    const parsed = parseCustomVoiceHotwords(custom.join("\n"));
    expect(parsed.active).toHaveLength(VOICE_HOTWORD_LIMIT);
    expect(parsed.overflow).toEqual(custom.slice(VOICE_HOTWORD_LIMIT));

    const context = voiceHotwords(["codex2"], ["Tiptap", "Tiptap"], custom.join("\n"));
    expect(splitSlot(context.title)).toHaveLength(VOICE_HOTWORD_LIMIT);
    expect(context.caption).toBe("");
    expect(context.description).toBe("");
  });

  it("cleanTinyAsrToken 和 isTinyAsrTokenValid 与 TinyASR 边界规则对齐", () => {
    expect(cleanTinyAsrToken("@rd-claude!")).toBe("rd-claude");
    expect(isTinyAsrTokenValid("SuperHive")).toBe(true);
    expect(isTinyAsrTokenValid("小红书")).toBe(true);
    expect(isTinyAsrTokenValid("gpt-4o")).toBe(true);
    expect(isTinyAsrTokenValid("O'Brien")).toBe(true);
    expect(isTinyAsrTokenValid("PR")).toBe(false);
    expect(isTinyAsrTokenValid("飞书")).toBe(false);
    expect(isTinyAsrTokenValid("a".repeat(33))).toBe(false);
    expect(isTinyAsrTokenValid("12345")).toBe(false);
  });
});
