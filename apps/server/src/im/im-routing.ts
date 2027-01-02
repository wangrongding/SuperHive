/**
 * 飞书里没法 @ 房间的 Agent（它们不在飞书通讯录里），这里把消息里的简写解析成 Agent 全名：
 * 「@codex 看下」「codex 看下」→「@rd-codex 看下」。按匹配强度分层，取最强的一层：
 * 全名相同 > 去掉公共前缀后相同 > 去掉前缀后开头相同 > 包含。后两层只用于带 @ 的写法：
 * 不带 @ 的开头一个词必须和名字完全对上，否则「code review」「open 一下」会被误当成 rd-codex、rd-opencode。
 * 一层里多个候选就交给人点选，不猜。
 */

import {
  MENTION_MAX_LENGTH,
  maskNonMentionText,
  parseMentions,
  resolveMentionToken,
} from "@superhive/protocol";

export type AliasResult =
  | { kind: "none" }
  | { kind: "resolved"; content: string }
  | { kind: "ambiguous"; token: string; candidates: string[] };

/** 房间里 Agent 名字的公共前缀（到最后一个分隔符为止），如 rd-claude、rd-codex 的「rd-」 */
export function commonPrefix(names: string[]): string {
  if (names.length < 2) return "";
  let prefix = names[0]!.toLowerCase();
  for (const name of names.slice(1)) {
    const lower = name.toLowerCase();
    let index = 0;
    while (index < prefix.length && prefix[index] === lower[index]) index += 1;
    prefix = prefix.slice(0, index);
  }
  const cut = Math.max(prefix.lastIndexOf("-"), prefix.lastIndexOf("_"), prefix.lastIndexOf("."));
  return cut >= 0 ? prefix.slice(0, cut + 1) : "";
}

export function matchAgents(token: string, agents: string[], mode: "exact" | "loose"): string[] {
  const query = token.toLowerCase();
  if (!query) return [];
  const prefix = commonPrefix(agents);
  const short = (name: string) => {
    const lower = name.toLowerCase();
    return prefix && lower.startsWith(prefix) ? lower.slice(prefix.length) : lower;
  };
  const tiers: Array<(name: string) => boolean> = [
    (name) => name.toLowerCase() === query,
    (name) => short(name) === query,
    ...(mode === "loose"
      ? [
          (name: string) => short(name).startsWith(query) || name.toLowerCase().startsWith(query),
          ...(query.length >= 2 ? [(name: string) => name.toLowerCase().includes(query)] : []),
        ]
      : []),
  ];
  for (const tier of tiers) {
    const hits = agents.filter(tier);
    if (hits.length) return hits;
  }
  return [];
}

// 群聊和私聊统一使用协议的提及左边界，避免把邮箱里的域名（如 user@cl.）改写或触发消歧。
const MENTION = /(?<![A-Za-z0-9_.])@([\p{L}\p{N}_.-]+)/gu;
const LEADING_WORD = /^([A-Za-z][A-Za-z0-9_.-]{1,31})(?=[\s,，:：])/;

function dotNamesOf(names: Iterable<string>): Set<string> | undefined {
  let set: Set<string> | undefined;
  for (const name of names) {
    if (name.endsWith(".") && name.replace(/\.+$/, "").length > 0) {
      set ??= new Set();
      set.add(name.toLocaleLowerCase());
    }
  }
  return set;
}

function needsDotSeparator(
  agent: string,
  rest: string,
  knownDotNames: ReadonlySet<string> | undefined,
): boolean {
  if (!rest.startsWith(".")) return false;
  const trailing = /^[\p{L}\p{N}_.-]+/u.exec(rest)?.[0];
  if (!trailing) return false;
  const resolved = resolveMentionToken(`${agent}${trailing}`, knownDotNames);
  return resolved.toLocaleLowerCase() !== agent.toLocaleLowerCase();
}

export function resolveAliases(text: string, agents: string[], privateFeishu = false): AliasResult {
  if (!agents.length) return { kind: "none" };
  const exact = new Set(agents.map((name) => name.toLowerCase()));
  const knownDotNames = dotNamesOf(agents);
  let changed = false;
  let ambiguous: AliasResult | undefined;
  // 引号、代码、引用行里写的 @简写 是举例，服务端不当提及，这里也不补全、不弹卡片问是谁
  const masked = maskNonMentionText(text);
  const content = text.replace(MENTION, (whole, token: string, offset: number) => {
    if (ambiguous || masked[offset] !== "@") return whole;
    const trimmed = resolveMentionToken(token, knownDotNames);
    if (!trimmed || trimmed.length > MENTION_MAX_LENGTH || exact.has(trimmed.toLowerCase()))
      return whole;
    const suffix = token.slice(trimmed.length);
    const hits = matchAgents(trimmed, agents, "loose");
    if (hits.length === 1) {
      changed = true;
      const sep = needsDotSeparator(hits[0]!, suffix, knownDotNames) ? " " : "";
      return `@${hits[0]}${sep}${suffix}`;
    }
    if (hits.length > 1) ambiguous = { kind: "ambiguous", token: trimmed, candidates: hits };
    return whole;
  });
  if (ambiguous) return ambiguous;
  if (changed) return { kind: "resolved", content };
  // 不带 @ 的开头一个词：只认完全对上的名字，避免把普通英文单词误当成 Agent
  void privateFeishu;
  if (parseMentions(text, agents).length > 0) return { kind: "none" };
  const word = LEADING_WORD.exec(text)?.[1];
  if (!word) return { kind: "none" };
  const hits = matchAgents(word, agents, "exact");
  if (hits.length === 1) {
    return { kind: "resolved", content: `@${hits[0]}${text.slice(word.length)}` };
  }
  if (hits.length > 1) return { kind: "ambiguous", token: word, candidates: hits };
  return { kind: "none" };
}

/** 选好之后：把简写换成选中的全名（保留句末的 . / ...，若会与房间内带点成员名碰撞则用空格隔开） */
export function applyChoice(
  text: string,
  token: string,
  agent: string,
  privateFeishu = false,
  knownNames?: Iterable<string>,
): string {
  void privateFeishu;
  const knownDotNames = dotNamesOf(knownNames ? [token, agent, ...knownNames] : [token, agent]);
  for (const match of maskNonMentionText(text).matchAll(MENTION)) {
    const trimmed = resolveMentionToken(match[1]!, knownDotNames);
    if (trimmed === token) {
      const rest = text.slice(match.index + 1 + trimmed.length);
      const sep = needsDotSeparator(agent, rest, knownDotNames) ? " " : "";
      return text.slice(0, match.index) + `@${agent}${sep}` + rest;
    }
  }
  if (LEADING_WORD.exec(text)?.[1] === token) return `@${agent}${text.slice(token.length)}`;
  return `@${agent} ${text}`;
}
