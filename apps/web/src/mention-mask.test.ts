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
      "@worker. Please review and Thanks @worker.. and @worker hi",
      "```console\n```~\n@codex.\n```",
      "```console\n```~\n@codex.\n```\n@bob.",
      "~~~console\n~~~`\n@codex.\n~~~\n@bob.",
      "````md\n```ts\n@codex.\n```\n````\n@bob",
      "```@codex.",
      "~~~ @codex.",
      "```@codex.``` @bob.",
      "```console\r\n```~\r\n@codex.\r\n```\r\n@bob.",
      "",
    ];
    const knownSets: Array<readonly string[] | undefined> = [
      undefined,
      ["worker.", "worker", "helper.", "."],
    ];
    for (const known of knownSets) {
      for (const sample of samples) {
        expect(maskMarkdownCode(sample)).toBe(protocol.maskMarkdownCode(sample));
        expect(maskQuotePairs(sample)).toBe(protocol.maskQuotePairs(sample));
        expect(maskQuotedText(sample)).toBe(protocol.maskQuotedText(sample));
        expect(maskNonMentionText(sample)).toBe(protocol.maskNonMentionText(sample));
        expect(matchMentionTokens(sample, known)).toEqual(
          protocol.matchMentionTokens(sample, known),
        );
        expect(matchMentions(sample, known)).toEqual(protocol.matchMentions(sample, known));
        expect(parseMentions(sample, known)).toEqual(protocol.parseMentions(sample, known));
      }
    }
    expect(stripTrailingMentionDots("gpt-5.5...")).toBe(
      protocol.stripTrailingMentionDots("gpt-5.5..."),
    );
  });

  it("跨边界组合矩阵（句末点、省略号、历史带点名、32 字符边界、富文本加粗、邮箱/代码/引号）与协议包全量一致", () => {
    const u31 = "a".repeat(31);
    const u32 = "b".repeat(32);
    const u33 = "c".repeat(33);
    const prefixes = [
      "",
      " ",
      "中文",
      "(",
      "a",
      "user",
      "「",
      "`",
      "> ",
      "```console\n```~\n",
      "~~~console\n~~~`\n",
      "````md\n```ts\n",
      "```",
      "~~~ ",
    ];
    const cores = [
      "codex",
      "gpt-5",
      "gpt-5.5",
      "worker.",
      "worker",
      "helper..",
      ".",
      "...",
      u31,
      u32,
      u33,
      `${u31}.`,
    ];
    const suffixes = ["", ".", "..", "...", " ", "。", ")", "**5**", ".**5**", ".com", "」", "`"];
    const knownSets: Array<readonly string[] | undefined> = [
      undefined,
      ["worker.", "worker", "helper..", "."],
    ];
    let checked = 0;
    for (const prefix of prefixes) {
      for (const core of cores) {
        for (const suffix of suffixes) {
          const text = `${prefix}@${core}${suffix}`;
          for (const known of knownSets) {
            expect(matchMentionTokens(text, known)).toEqual(
              protocol.matchMentionTokens(text, known),
            );
            expect(matchMentions(text, known)).toEqual(protocol.matchMentions(text, known));
            expect(parseMentions(text, known)).toEqual(protocol.parseMentions(text, known));
            checked += 1;
          }
        }
      }
    }
    expect(checked).toBe(prefixes.length * cores.length * suffixes.length * knownSets.length);
  });
});
