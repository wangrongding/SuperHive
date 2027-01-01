import type { RecognizerContext } from "./tinyasr";

/**
 * 常用开发词（兜底权重 1.0）：夹在中文里最容易听错的词。
 * 去掉会被 TinyASR 过滤的 2 字词（如 PR），补入 SuperHive 与常用 Agent 名。
 */
const COMMON =
  "SuperHive Claude Codex Gemini Copilot Grok GitHub README API TypeScript React typecheck merge main bug staging log push commit revert deploy".split(
    " ",
  );

/** TinyASR `MAX_PHRASES = 32`：三级合计上限，超出后模型按内部评分截断 */
export const VOICE_HOTWORD_LIMIT = 32;
/** 文本输入上限：防误贴大段日志撑爆 localStorage */
export const VOICE_HOTWORDS_RAW_MAX = 2_000;
const MAX_NAMES = 8;

/** 英文名字、代码里的词：至少三个字母，不收路径和文件名里的 */
const WORD = /(?<![\w/.@-])[A-Za-z][A-Za-z0-9-]{2,23}(?![\w/@-]|\.\w)/g;
const URL = /\b[a-z][a-z0-9+.-]*:\/\/\S+/gi;

/** 与 TinyASR `src/context.rs` `clean_token` / `is_pronounceable` 保持一致 */
const LEADING_TRIM = /^[@#([{"'«“—–-]+/u;
const TRAILING_TRIM = /[^\p{L}\p{N}]+$/u;
const LETTER = /\p{Alphabetic}/u;
const NUMBER = /\p{N}/u;
/** 自定义热词分隔符：换行、英文/中文逗号、顿号、分号；保留空格以支持双词专名（如 Claude Code） */
const CUSTOM_SPLIT = /[\r\n,，、;；]+/;

export type SkippedHotwordReason = "too-short" | "unsupported";

export type SkippedHotword = {
  text: string;
  reason: SkippedHotwordReason;
};

export type ParsedCustomHotwords = {
  /** 实际传给 TinyASR `title`（权重 2.0）的去重有效词条，最多 32 条 */
  active: string[];
  /** 超出 32 条上限而未生效的词条 */
  overflow: string[];
  /** 会被当前模型跳过的词条（少于 3 字、超 32 字，或含 _ / . 等不支持字符、数字超过 2 位） */
  skipped: SkippedHotword[];
  /** 预计在 TinyASR `title` 槽位里产生的候选数（多词专名会额外产生相邻双词 bigram） */
  estimatedSlots: number;
};

export function cleanTinyAsrToken(raw: string): string {
  return raw.replace(LEADING_TRIM, "").replace(TRAILING_TRIM, "");
}

function classifyToken(raw: string): "valid" | SkippedHotwordReason {
  const cleaned = cleanTinyAsrToken(raw);
  const chars = [...cleaned];
  if (chars.length === 0 || chars.length > 32) return "unsupported";
  let letters = 0;
  let digits = 0;
  for (const ch of chars) {
    if (LETTER.test(ch)) {
      letters += 1;
    } else if (NUMBER.test(ch)) {
      digits += 1;
    } else if (ch !== "-" && ch !== "'" && ch !== "’") {
      return "unsupported";
    }
  }
  if (digits > 2) return "unsupported";
  if (chars.length < 3) return letters > 0 ? "too-short" : "unsupported";
  return letters >= 2 ? "valid" : "unsupported";
}

export function isTinyAsrTokenValid(raw: string): boolean {
  return classifyToken(raw) === "valid";
}

/** 估算一条 `title` 词条在 TinyASR 中产生的候选数（单词 1 个，连续 k 个有效词为 2k - 1 个） */
function estimateTitleCandidates(validTokens: readonly string[]): number {
  return validTokens.length > 0 ? validTokens.length * 2 - 1 : 0;
}

/**
 * 解析并校验用户填写的自定义热词（支持换行、中英文逗号、顿号、分号分隔）。
 * 每条内部保留空格，供 TinyASR `title` 自动提取双词专名（如 `Claude Code`）。
 */
export function parseCustomVoiceHotwords(
  input: string | readonly string[] = "",
): ParsedCustomHotwords {
  const rawItems =
    typeof input === "string"
      ? input.split(CUSTOM_SPLIT)
      : input.flatMap((entry) => entry.split(CUSTOM_SPLIT));

  const active: string[] = [];
  const overflow: string[] = [];
  const skipped: SkippedHotword[] = [];
  const seenValid = new Set<string>();
  const seenSkipped = new Set<string>();
  let estimatedSlots = 0;

  for (const rawItem of rawItems) {
    const normalized = rawItem.trim().replace(/[ \t]+/g, " ");
    if (!normalized) continue;

    const tokens = normalized.split(" ");
    const validTokens: string[] = [];
    const reasons: SkippedHotwordReason[] = [];

    for (const token of tokens) {
      const result = classifyToken(token);
      if (result === "valid") {
        validTokens.push(cleanTinyAsrToken(token));
      } else {
        reasons.push(result);
      }
    }

    if (validTokens.length === 0) {
      const skipKey = normalized.toLowerCase();
      if (!seenSkipped.has(skipKey)) {
        seenSkipped.add(skipKey);
        const reason: SkippedHotwordReason =
          reasons.length > 0 && reasons.every((item) => item === "too-short")
            ? "too-short"
            : "unsupported";
        skipped.push({ text: normalized, reason });
      }
      continue;
    }

    const cleanedPhrase = validTokens.join(" ");
    const key = cleanedPhrase.toLowerCase();
    if (seenValid.has(key)) continue;
    seenValid.add(key);

    if (active.length < VOICE_HOTWORD_LIMIT) {
      active.push(cleanedPhrase);
      estimatedSlots += estimateTitleCandidates(validTokens);
    } else {
      overflow.push(cleanedPhrase);
    }
  }

  return { active, overflow, skipped, estimatedSlots };
}

/**
 * 构建传给 TinyASR 的三级热词：
 * - `title`（权重 2.0）：用户自定义热词，最高优先，不被自动热词挤掉；
 * - `caption`（权重 1.3）：当前房间名、成员名（最多 8 个）和最近消息里跨多条反复出现的英文词；
 * - `description`（权重 1.0）：常用开发词，填满 32 条剩余名额。
 *
 * 所有词只在这台设备上给识别用，不发到任何地方。
 */
export function voiceHotwords(
  names: readonly string[],
  messages: readonly string[],
  custom: string | readonly string[] = "",
): RecognizerContext {
  const parsed = parseCustomVoiceHotwords(custom);
  const claimed = new Set<string>();
  for (const phrase of parsed.active) {
    claimed.add(phrase.toLowerCase());
    for (const token of phrase.split(" ")) {
      claimed.add(token.toLowerCase());
    }
  }

  let remaining = Math.max(0, VOICE_HOTWORD_LIMIT - parsed.estimatedSlots);
  const captionList: string[] = [];
  const descriptionList: string[] = [];

  const addTo = (target: string[], word: string): boolean => {
    if (remaining <= 0) return false;
    const key = word.toLowerCase();
    if (claimed.has(key)) return false;
    claimed.add(key);
    target.push(word);
    remaining -= 1;
    return true;
  };

  let addedNames = 0;
  for (const rawName of names) {
    if (addedNames >= MAX_NAMES || remaining <= 0) break;
    for (const piece of rawName.trim().split(/\s+/)) {
      if (addedNames >= MAX_NAMES || remaining <= 0) break;
      if (!isTinyAsrTokenValid(piece)) continue;
      if (addTo(captionList, cleanTinyAsrToken(piece))) {
        addedNames += 1;
      }
    }
  }

  const seenMessages = new Map<string, { word: string; count: number }>();
  for (const message of messages) {
    // 一条里说多少遍（含大小写变体）都只算一次，免得贴一段日志就占满
    const perMessage = new Map<string, string>();
    for (const word of message.replace(URL, " ").match(WORD) ?? []) {
      if (!isTinyAsrTokenValid(word)) continue;
      const key = word.toLowerCase();
      if (!perMessage.has(key)) perMessage.set(key, word);
    }
    for (const [key, word] of perMessage) {
      const entry = seenMessages.get(key);
      if (entry) entry.count += 1;
      else seenMessages.set(key, { word, count: 1 });
    }
  }

  [...seenMessages.values()]
    .filter((entry) => entry.count > 1)
    .sort((a, b) => b.count - a.count)
    .forEach((entry) => {
      addTo(captionList, entry.word);
    });

  for (const word of COMMON) {
    if (remaining <= 0) break;
    addTo(descriptionList, word);
  }

  // 条目间用独立逗号隔开：防止 TinyASR `title` 把两条独立热词拼成无意义的相邻双词词组
  return {
    title: parsed.active.join(" , "),
    caption: captionList.join(" , "),
    description: descriptionList.join(" , "),
  };
}
