import { describe, expect, it } from "vitest";
import { applyChoice, commonPrefix, resolveAliases } from "./im-routing.js";

const agents = ["rd-claude", "rd-claude2", "rd-claude3", "rd-codex", "rd-omp"];

describe("Agent 简写", () => {
  it("公共前缀到分隔符为止", () => {
    expect(commonPrefix(agents)).toBe("rd-");
    expect(commonPrefix(["alpha", "beta"])).toBe("");
  });

  it("唯一匹配补全成全名：带 @ 或消息开头的英文词", () => {
    expect(resolveAliases("@codex 看下测试", agents)).toEqual({
      kind: "resolved",
      content: "@rd-codex 看下测试",
    });
    expect(resolveAliases("codex 看下测试", agents)).toEqual({
      kind: "resolved",
      content: "@rd-codex 看下测试",
    });
    expect(resolveAliases("claude2，你看看", agents)).toEqual({
      kind: "resolved",
      content: "@rd-claude2，你看看",
    });
    // 去掉前缀后完全相同优先：claude 就是 rd-claude
    expect(resolveAliases("@claude 帮忙", agents)).toMatchObject({ content: "@rd-claude 帮忙" });
    // 全名照旧
    expect(resolveAliases("@rd-omp 你好", agents)).toEqual({ kind: "none" });
  });

  it("多个匹配交给人选，没匹配到按普通文字处理", () => {
    expect(resolveAliases("@cl 看下", agents)).toEqual({
      kind: "ambiguous",
      token: "cl",
      candidates: ["rd-claude", "rd-claude2", "rd-claude3"],
    });
    expect(resolveAliases("test 一下这个", agents)).toEqual({ kind: "none" });
    expect(resolveAliases("今天天气不错", agents)).toEqual({ kind: "none" });
    expect(resolveAliases("hello world", agents)).toEqual({ kind: "none" });
    // 不带 @ 的开头英文词只认完整名字：普通词不能因为是名字的开头就被派给 Agent
    const more = [...agents, "rd-opencode"];
    expect(resolveAliases("code review 一下这个 PR", more)).toEqual({ kind: "none" });
    expect(resolveAliases("open 一下日志", more)).toEqual({ kind: "none" });
    expect(resolveAliases("cl 看下", more)).toEqual({ kind: "none" });
    // 带 @ 时仍可用开头简写
    expect(resolveAliases("@open 看下", more)).toMatchObject({ content: "@rd-opencode 看下" });
  });

  it("飞书私聊只替换实际点名的简写，保留前面的邮箱和示例", () => {
    const examples = "user@cl 「@cl」 `@cl`";
    expect(resolveAliases(examples, agents, true)).toEqual({ kind: "none" });
    expect(resolveAliases(`${examples} 请@cl`, agents, true).kind).toBe("ambiguous");
    expect(applyChoice(`${examples} 请@cl`, "cl", "rd-claude", true)).toBe(
      `${examples} 请@rd-claude`,
    );
    expect(resolveAliases("rd-codex 看 user@cl", agents, true)).toMatchObject({
      content: "@rd-codex 看 user@cl",
    });
  });

  it("选好之后替换原来的简写", () => {
    expect(applyChoice("@cl 看下", "cl", "rd-claude3")).toBe("@rd-claude3 看下");
    expect(applyChoice("cl 看下", "cl", "rd-claude3")).toBe("@rd-claude3 看下");
    expect(applyChoice("@rd-cl 看下", "rd-cl", "rd-claude")).toBe("@rd-claude 看下");
  });
});

describe("引号里的 @简写", () => {
  it("引号、代码、引用行里举例的不补全，也不弹卡片问是谁", () => {
    expect(resolveAliases("他说「@claude 看下」", agents)).toEqual({ kind: "none" });
    expect(resolveAliases("> @claude 原话\n\n`@codex` 是例子", agents)).toEqual({ kind: "none" });
    expect(resolveAliases("@codex 看下「@claude」", agents)).toEqual({
      kind: "resolved",
      content: "@rd-codex 看下「@claude」",
    });
  });

  it("只有引号里写了 @ 时，开头的完整名字照常认", () => {
    expect(resolveAliases("rd-codex 看下「@x」", agents)).toEqual({
      kind: "resolved",
      content: "@rd-codex 看下「@x」",
    });
  });

  it("句末的句号、省略号留在 @提及 外，裸 @. / @... 不算提及", () => {
    const withDot = [...agents, "rd-gpt-5.5"];
    expect(resolveAliases("can you check this, @codex.", withDot)).toEqual({
      kind: "resolved",
      content: "can you check this, @rd-codex.",
    });
    expect(resolveAliases("over to you @codex... and @gpt-5.5.", withDot, true)).toEqual({
      kind: "resolved",
      content: "over to you @rd-codex... and @rd-gpt-5.5.",
    });
    // 全名后跟句号已经是精确命中，不再重复替换
    expect(resolveAliases("thanks @rd-codex.", withDot)).toEqual({ kind: "none" });
    // 歧义简写带句号时 token 不含句号，选好后把句号留在后面
    expect(resolveAliases("check this, @cl.", withDot)).toEqual({
      kind: "ambiguous",
      token: "cl",
      candidates: ["rd-claude", "rd-claude2", "rd-claude3"],
    });
    expect(applyChoice("check this, @cl.", "cl", "rd-claude3")).toBe("check this, @rd-claude3.");
    expect(applyChoice("check this, @cl...", "cl", "rd-claude3", true)).toBe(
      "check this, @rd-claude3...",
    );
    expect(applyChoice("user@cl 「@cl」 check @cl.", "cl", "rd-claude2", true)).toBe(
      "user@cl 「@cl」 check @rd-claude2.",
    );
    // 裸 @. / @... 不误判成提及，也不挡住开头的完整名字
    expect(resolveAliases("check @. and @...", withDot)).toEqual({ kind: "none" });
    expect(resolveAliases("codex 看下 @.", withDot)).toEqual({
      kind: "resolved",
      content: "@rd-codex 看下 @.",
    });
    expect(resolveAliases("codex 看下 @...", withDot, true)).toEqual({
      kind: "resolved",
      content: "@rd-codex 看下 @...",
    });
    // 群聊里邮箱（user@cl. / user@codex.）同样按左边界豁免，不被改写也不触发消歧
    expect(resolveAliases("发给 user@cl. 看下", withDot, false)).toEqual({ kind: "none" });
    expect(resolveAliases("发给 user@codex. 看下", withDot, false)).toEqual({ kind: "none" });
    expect(applyChoice("发给 user@cl. 再问 @cl.", "cl", "rd-claude2", false)).toBe(
      "发给 user@cl. 再问 @rd-claude2.",
    );
    // 历史末尾带点成员（helper. 与 helper 共存）保持精确命中，不剥点也不重复加点
    expect(resolveAliases("@helper. 看下", ["helper.", "helper"], true)).toEqual({ kind: "none" });
    expect(resolveAliases("@helper. 看下", ["helper."], false)).toEqual({ kind: "none" });
    // 选人卡从 helper / helper. 中选无点 helper 时，与句末句点/省略号隔开，避免拼回 @helper. 误派给 helper.
    expect(
      applyChoice("Could you check this @hel.", "hel", "helper", true, ["helper", "helper."]),
    ).toBe("Could you check this @helper .");
    expect(
      applyChoice("Could you check this @hel...", "hel", "helper", true, ["helper", "helper."]),
    ).toBe("Could you check this @helper ...");
    expect(
      applyChoice("Could you check this @hel.", "hel", "helper.", true, ["helper", "helper."]),
    ).toBe("Could you check this @helper..");
  });
});
