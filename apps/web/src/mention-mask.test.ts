import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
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
      "请检查以下示例\n\n1. 示例\n\n\t~~~text\n   @codex.\n   ~~~\n\n@jade.",
      "请检查以下示例\r\n\r\n- 示例\r\n\r\n\t```text\r\n   @codex.\r\n   ```\r\n\r\n@jade.",
      "```console\n\t```\n@codex.\n```\n@jade.",
      "1. outer\n   - inner\n     ```text\n     @codex.\n     ```\n@jade.",
      "1. 示例\n@bob\n\t~~~text\n   @codex.\n   ~~~\n\n@jade.",
      "Check\n\n9. first\n10. second\n\n   ~~~text\n@codex.\n~~~\n\n@jade.",
      "Check\n\n- \n   ~~~text\n  @codex.\n  ~~~\n\n@jade.",
      "Check\n\n- first\n  1. one\n  2. ```text\n     @codex.\n     ```\n\n@jade.",
      "Title\n===\n    @codex.\n\n@jade.",
      "10. item\n    > @codex.\n    > @alice.\n\n@jade.",
      "Check\n\n> quote\n\t> @codex.\n\n@jade.",
      "Check\n\n> quote\n \t> @codex.\n\n@jade.",
      "Check\n\n10. > quote\n\t\t> @codex.\n\n@jade.",
      "Check\n\n> - item\n\t> @codex.\n\n@jade.",
      "Check\n\npara\n\t> @codex.\n\n@jade.",
      "Check\n\n- first\n100. second\n    > @codex.\n\n@jade.",
      "Check\n\n1. first\n100) second\n    > @codex.\n\n@jade.",
      "Check\n\n- first\n2.   second\n    > @codex.\n\n@jade.",
      "Check\n\n- first\n2.   second\n     > @codex.\n\n@jade.",
      "Check\n\n> quote\n100. second\n    > @codex.\n\n@jade.",
      "Check\n\npara\n100. second\n    > @codex.\n\n@jade.",
      "Check\n\n- first\n  para\n  2. second\n    > @codex.\n\n@jade.",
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

  it("列表容器内相对缩进、Tab 展开与顶层伪结束符，与 ReactMarkdown（remark-gfm + remark-breaks）渲染结果 100% 一致", () => {
    const renderedMentions = (md: string): string[] => {
      const html = renderToStaticMarkup(
        React.createElement(ReactMarkdown, { remarkPlugins: [remarkGfm, remarkBreaks] }, md),
      );
      const stripped = html
        .replace(/<blockquote[\s\S]*?<\/blockquote>/g, " ")
        .replace(/<pre[\s\S]*?<\/pre>/g, " ")
        .replace(/<code[\s\S]*?<\/code>/g, " ")
        .replace(/<[^>]+>/g, " ");
      const names = new Set<string>();
      for (const match of stripped.matchAll(/@([a-zA-Z0-9_-]+)/g)) {
        names.add(match[1]!);
      }
      return [...names];
    };

    const cases: Array<[string, string]> = [];
    // 有序/无序列表 × LF/CRLF × 反引号/波浪线 × 7 组 Tab/空格缩进（含 #30783 全部 24 组）
    for (const marker of ["1.", "-", "10.", "*"]) {
      for (const eol of ["\n", "\r\n"]) {
        for (const fence of ["```", "~~~"]) {
          for (const [openInd, bodyInd, closeInd] of [
            ["\t", "   ", "   "],
            ["\t", "\t", "\t"],
            ["   ", "\t", "\t"],
            ["   ", "   ", "   "],
            ["    ", "    ", "    "],
            ["    ", "   ", "   "],
            ["\t", "    ", "    "],
          ]) {
            const md = [
              "请检查以下示例",
              "",
              `${marker} 示例`,
              "",
              `${openInd}${fence}text`,
              `${bodyInd}@codex.`,
              `${closeInd}${fence}`,
              "",
              "@jade.",
            ].join(eol);
            cases.push([`${marker}/${eol === "\n" ? "LF" : "CRLF"}/${fence}/${openInd}`, md]);
          }
        }
      }
    }
    cases.push(
      ["top-level tab pseudo close", "```console\n\t```\n@codex.\n```\n@jade."],
      ["top-level tilde tab pseudo close", "~~~console\n\t~~~\n@codex.\n~~~\n@jade."],
      ["top-level mixed close", "```console\n```~\n@codex.\n```\n@jade."],
      ["list same-line fence", "1. ```text\n   @codex.\n   ```\n\n@jade."],
      ["nested list fence", "1. outer\n   - inner\n     ```text\n     @codex.\n     ```\n@jade."],
      ["ol exit closes fence", "1. 示例\n\n   ~~~text\n   @codex.\n  ~~~\n\n@jade."],
      ["empty list item + blank + tab", "1.\n\n\t~~~text\n   @codex.\n   ~~~\n\n@jade."],
      ["lazy para + tab fence", "1. 示例\n@bob\n\t~~~text\n   @codex.\n   ~~~\n\n@jade."],
      ["list + tab para no blank", "1. 示例\n\t@codex.\n\n@jade."],
      ["top-level 4-space indented code", "示例\n\n    @codex.\n\n@jade."],
    );

    // #30804：连续编号、第二项双空格/空项、带尾空格空项（5 类 × 2 围栏 × LF/CRLF = 20 组）及嵌套第二项开围栏
    for (const eol of ["\n", "\r\n"]) {
      for (const fence of ["```", "~~~"]) {
        const tag = `${eol === "\n" ? "LF" : "CRLF"}/${fence}`;
        cases.push(
          [
            `9->10/${tag}`,
            [
              "Check",
              "",
              "9. first",
              "10. second",
              "",
              `   ${fence}text`,
              "@codex.",
              fence,
              "",
              "@jade.",
            ].join(eol),
          ],
          [
            `1->2-double-space/${tag}`,
            [
              "Check",
              "",
              "1. first",
              "2.  second",
              "",
              `   ${fence}text`,
              "@codex.",
              fence,
              "",
              "@jade.",
            ].join(eol),
          ],
          [
            `9->10-empty/${tag}`,
            [
              "Check",
              "",
              "9. first",
              "10.",
              `   ${fence}text`,
              "@codex.",
              fence,
              "",
              "@jade.",
            ].join(eol),
          ],
          [
            `dash-empty-trailing-space/${tag}`,
            ["Check", "", "- ", `   ${fence}text`, "  @codex.", `  ${fence}`, "", "@jade."].join(
              eol,
            ),
          ],
          [
            `star-empty-trailing-space/${tag}`,
            ["Check", "", "* ", `   ${fence}text`, "  @codex.", `  ${fence}`, "", "@jade."].join(
              eol,
            ),
          ],
          [
            `dash-sibling-empty/${tag}`,
            [
              "Check",
              "",
              "- first",
              "- ",
              `   ${fence}text`,
              "  @codex.",
              `  ${fence}`,
              "",
              "@jade.",
            ].join(eol),
          ],
          [
            `nested-second-item-fence/${tag}`,
            [
              "Check",
              "",
              "- first",
              "  1. one",
              `  2. ${fence}text`,
              "     @codex.",
              `     ${fence}`,
              "",
              "@jade.",
            ].join(eol),
          ],
          [
            `nested-outer-sibling/${tag}`,
            [
              "Check",
              "",
              "1. outer1",
              "   - inner1",
              `2. ${fence}text`,
              "   @codex.",
              `   ${fence}`,
              "",
              "@jade.",
            ].join(eol),
          ],
        );
      }
    }

    // Setext 标题后 4 空格缩进代码、列表内显式 > 引用块及其他 CommonMark 边界
    cases.push(
      ["setext ===", "Title\n===\n    @codex.\n\n@jade."],
      ["setext single -", "Title\n-\n    @codex.\n\n@jade."],
      ["setext ---", "Title\n---\n    @codex.\n\n@jade."],
      ["setext === in list", "1. Title\n   ===\n       @codex.\n\n@jade."],
      ["setext - in list", "1. Title\n   -\n       @codex.\n\n@jade."],
      ["lazy === in list not setext", "1. Title\n===\n    @codex.\n\n@jade."],
      ["=== after blank not setext", "Title\n\n===\n    @codex.\n\n@jade."],
      ["list explicit quote - >", "- > @codex.\n\n@jade."],
      ["list explicit quote 1. >", "1. > @codex.\n\n@jade."],
      ["list explicit quote 10. multiline", "10. item\n    > @codex.\n    > @alice.\n\n@jade."],
      ["list explicit quote after para", "- @bob\n  > @codex.\n\n@jade."],
      ["list explicit quote with fence", "- > ```text\n  > @codex.\n  > ```\n\n@jade."],
      ["empty item with tab", "-\t\n  ~~~text\n  @codex.\n  ~~~\n\n@jade."],
      ["empty item with 3 trailing spaces", "-   \n  ```text\n  @codex.\n  ```\n\n@jade."],
      ["ordered ) marker 9)->10)", "9) first\n10) second\n\n   ~~~text\n@codex.\n~~~\n\n@jade."],
      ["99->100 tight fence", "99. a\n100. ```text\n     @codex.\n     ```\n@jade."],
      ["1. fence close with 3sp+tab", "1. ```text\n   @codex.\n   \t```\n@jade."],
      [
        "10. fence pseudo-close with 4sp+tab",
        "10. ```text\n    @codex.\n    \t```\n    @alice.\n    ```\n@jade.",
      ],
      ["thematic break beats list", "- a\n- - -\n    @codex.\n\n@jade."],
      ["10. 5 spaces indented first line", "10.     @codex.\n\n@jade."],
      ["unclosed backtick before >", "@bob `code\n> not code` @alice"],
    );

    // #30843：引用容器懒续行缩进后显式 >（含 Tab/空格/列表内引用/引用内列表 + 非引用对照）与切换列表标记矩阵（76 组）
    for (const eol of ["\n", "\r\n"]) {
      const tag = eol === "\n" ? "LF" : "CRLF";
      cases.push(
        [`quote-tab>/${tag}`, ["Check", "", "> quote", "\t> @codex.", "", "@jade."].join(eol)],
        [`quote-sp-tab>/${tag}`, ["Check", "", "> quote", " \t> @codex.", "", "@jade."].join(eol)],
        [`quote-4sp>/${tag}`, ["Check", "", "> quote", "    > @codex.", "", "@jade."].join(eol)],
        [
          `10.-quote-tabtab>/${tag}`,
          ["Check", "", "10. > quote", "\t\t> @codex.", "", "@jade."].join(eol),
        ],
        [
          `dash-quote-tab>/${tag}`,
          ["Check", "", "- item", "  > quote", "\t> @codex.", "", "@jade."].join(eol),
        ],
        [
          `1.-quote-tabtab>/${tag}`,
          ["Check", "", "1. item", "   > quote", "\t\t> @codex.", "", "@jade."].join(eol),
        ],
        [
          `quote-dash-tab>/${tag}`,
          ["Check", "", "> - item", "\t> @codex.", "", "@jade."].join(eol),
        ],
        [`quote-1.-tab>/${tag}`, ["Check", "", "> 1. item", "\t> @codex.", "", "@jade."].join(eol)],
        [`para-tab>-no-quote/${tag}`, ["Check", "", "para", "\t> @codex.", "", "@jade."].join(eol)],
        [
          `dash-para-tab>-no-quote/${tag}`,
          ["Check", "", "- para", "\t\t> @codex.", "", "@jade."].join(eol),
        ],
        [
          `dash->100.-4sp>/${tag}`,
          ["Check", "", "- first", "100. second", "    > @codex.", "", "@jade."].join(eol),
        ],
        [
          `dash->100.-5sp>/${tag}`,
          ["Check", "", "- first", "100. second", "     > @codex.", "", "@jade."].join(eol),
        ],
        [
          `dash->100.-4sp-tilde/${tag}`,
          [
            "Check",
            "",
            "- first",
            "100. second",
            "    ~~~text",
            "    @codex.",
            "    ~~~",
            "",
            "@jade.",
          ].join(eol),
        ],
        [
          `star->100.-4sp>/${tag}`,
          ["Check", "", "* first", "100. second", "    > @codex.", "", "@jade."].join(eol),
        ],
        [
          `plus->100.-4sp>/${tag}`,
          ["Check", "", "+ first", "100. second", "    > @codex.", "", "@jade."].join(eol),
        ],
        [
          `1.->100)-4sp>/${tag}`,
          ["Check", "", "1. first", "100) second", "    > @codex.", "", "@jade."].join(eol),
        ],
        [
          `1)->100.-4sp>/${tag}`,
          ["Check", "", "1) first", "100. second", "    > @codex.", "", "@jade."].join(eol),
        ],
        [
          `dash->2.3sp-4sp>/${tag}`,
          ["Check", "", "- first", "2.   second", "    > @codex.", "", "@jade."].join(eol),
        ],
        [
          `dash->2.3sp-5sp>/${tag}`,
          ["Check", "", "- first", "2.   second", "     > @codex.", "", "@jade."].join(eol),
        ],
        [
          `dash->2.2sp-3sp>/${tag}`,
          ["Check", "", "- first", "2.  second", "   > @codex.", "", "@jade."].join(eol),
        ],
        [
          `dash->2.2sp-4sp>/${tag}`,
          ["Check", "", "- first", "2.  second", "    > @codex.", "", "@jade."].join(eol),
        ],
        [
          `1.->dash-2sp>/${tag}`,
          ["Check", "", "1. first", "- second", "  > @codex.", "", "@jade."].join(eol),
        ],
        [
          `1.->star-3sp-3sp>/${tag}`,
          ["Check", "", "1. first", "*   second", "   > @codex.", "", "@jade."].join(eol),
        ],
        [
          `1.->star-3sp-4sp>/${tag}`,
          ["Check", "", "1. first", "*   second", "    > @codex.", "", "@jade."].join(eol),
        ],
        [
          `quote->100.-4sp>/${tag}`,
          ["Check", "", "> quote", "100. second", "    > @codex.", "", "@jade."].join(eol),
        ],
        [
          `quote->100.-5sp>/${tag}`,
          ["Check", "", "> quote", "100. second", "     > @codex.", "", "@jade."].join(eol),
        ],
        [
          `quote->empty-dash-2sp>/${tag}`,
          ["Check", "", "> quote", "- ", "  > @codex.", "", "@jade."].join(eol),
        ],
        [
          `dash->empty-star-2sp>/${tag}`,
          ["Check", "", "- first", "* ", "  > @codex.", "", "@jade."].join(eol),
        ],
        [
          `1.->empty-dash-2sp>/${tag}`,
          ["Check", "", "1. first", "- ", "  > @codex.", "", "@jade."].join(eol),
        ],
        [
          `para->100.-4sp>/${tag}`,
          ["Check", "", "para", "100. second", "    > @codex.", "", "@jade."].join(eol),
        ],
        [
          `dash->2sp-para->2sp-2.-4sp>/${tag}`,
          ["Check", "", "- first", "  para", "  2. second", "    > @codex.", "", "@jade."].join(
            eol,
          ),
        ],
        [
          `nested-outer-switch/${tag}`,
          ["Check", "", "- outer", "  - inner", "100. outer2", "    > @codex.", "", "@jade."].join(
            eol,
          ),
        ],
        [
          `nested-inner-switch-6sp/${tag}`,
          [
            "Check",
            "",
            "- outer",
            "  - inner",
            "  100. inner2",
            "      > @codex.",
            "",
            "@jade.",
          ].join(eol),
        ],
        [
          `nested-inner-switch-7sp/${tag}`,
          [
            "Check",
            "",
            "- outer",
            "  - inner",
            "  100. inner2",
            "       > @codex.",
            "",
            "@jade.",
          ].join(eol),
        ],
        [
          `dash->100.-blank-4sp>/${tag}`,
          ["Check", "", "- first", "100. second", "", "    > @codex.", "", "@jade."].join(eol),
        ],
        [
          `dash->100.-blank-5sp>/${tag}`,
          ["Check", "", "- first", "100. second", "", "     > @codex.", "", "@jade."].join(eol),
        ],
        [
          `1.->2)-blank-3sp-fence/${tag}`,
          [
            "Check",
            "",
            "1. first",
            "2) @bob",
            "",
            "   ```text",
            "   @codex.",
            "   ```",
            "",
            "@jade.",
          ].join(eol),
        ],
        [
          `dash->2.-blank-2sp-fence/${tag}`,
          [
            "Check",
            "",
            "- first",
            "2. @bob",
            "",
            "  ```text",
            "  @codex.",
            "  ```",
            "",
            "@jade.",
          ].join(eol),
        ],
      );
    }

    for (const [label, md] of cases) {
      expect(maskMarkdownCode(md), label).toBe(protocol.maskMarkdownCode(md));
      expect(maskMarkdownCode(md), label).toHaveLength(md.length);
      expect(maskNonMentionText(md), label).toBe(protocol.maskNonMentionText(md));
      expect(maskNonMentionText(md), label).toHaveLength(md.length);
      expect(parseMentions(md), label).toEqual(protocol.parseMentions(md));
      expect(parseMentions(md), label).toEqual(renderedMentions(md));
    }
  });
});
