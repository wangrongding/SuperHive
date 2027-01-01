import { describe, expect, it } from "vitest";
import * as protocol from "@superhive/protocol";
import {
  maskMarkdownCode,
  maskNonMentionText,
  maskQuotePairs,
  maskQuotedText,
  matchMentions,
  matchMentionTokens,
  parseMentions,
  stripTrailingMentionDots,
} from "./mention-mask";

describe("网页的 @ 遮挡与提及解析规则", () => {
  it("和协议包逐字一致：服务端唤醒谁，网页就高亮谁", () => {
    const u32 = "a".repeat(32);
    const u31 = "b".repeat(31);
    const samples = [
      "开头写「@rd-claude2 …」就行，@bob 你来",
      "他说「先找『@rd』再找 @codex」\n\n「a「@rd」b」",
      "看下「这个 @rd-claude」不对」 it’s ‘@x’ “@y”",
      "原话：「@rd 第一行\n第二行」\n\n左引号「\n\n@rd 右引号」",
      "> #12 · bob\n> 「@rd\n@codex 看下」\n  > > @kimi",
      "`「` @rd `」` ```\n「@x\n```\n@y」 a@b.com",
      `can you check this, @codex. @claude... @gpt-5.5. @gpt-5.5... @. @... @${u32}. @${u31}.. @${u31}.x 请@小明。`,
      "",
    ];
    for (const sample of samples) {
      expect(maskMarkdownCode(sample)).toBe(protocol.maskMarkdownCode(sample));
      expect(maskQuotePairs(sample)).toBe(protocol.maskQuotePairs(sample));
      expect(maskQuotedText(sample)).toBe(protocol.maskQuotedText(sample));
      expect(maskNonMentionText(sample)).toBe(protocol.maskNonMentionText(sample));
      expect(matchMentionTokens(sample)).toEqual(protocol.matchMentionTokens(sample));
      expect(matchMentions(sample)).toEqual(protocol.matchMentions(sample));
      expect(parseMentions(sample)).toEqual(protocol.parseMentions(sample));
    }
    expect(stripTrailingMentionDots("gpt-5.5...")).toBe(
      protocol.stripTrailingMentionDots("gpt-5.5..."),
    );
  });
});
