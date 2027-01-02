/*
 * 哪些地方写的 @名字 不算提及：与 @superhive/protocol 的 maskMarkdownCode / maskQuotePairs /
 * maskQuotedText / maskNonMentionText 逐字一致（网页只导入协议类型，避免把 zod 打进页面包）。
 * 服务端按这套规则决定唤醒谁，输入框高亮、消息里的 @ 高亮也按它来，看到高亮的才是真的 @。
 */

type MarkdownLineCursor = { index: number; col: number; virtualSpaces: number };
type ListMarkerKind = "-" | "+" | "*" | "." | ")";
type MarkdownContainer =
  | { kind: "list"; markerKind: ListMarkerKind; indent: number; emptyFirstLine: boolean }
  | { kind: "blockquote" };

function skipMarkdownSpaces(
  line: string,
  cursor: MarkdownLineCursor,
  maxCols = Number.POSITIVE_INFINITY,
): number {
  let consumed = 0;
  while (consumed < maxCols) {
    if (cursor.virtualSpaces > 0) {
      const take = Math.min(cursor.virtualSpaces, maxCols - consumed);
      cursor.virtualSpaces -= take;
      cursor.col += take;
      consumed += take;
      continue;
    }
    const ch = line[cursor.index];
    if (ch === " ") {
      cursor.index += 1;
      cursor.col += 1;
      consumed += 1;
    } else if (ch === "\t") {
      // CommonMark §2.2：制表符按 4 列制表位展开，被容器部分消耗后剩余列保留为虚拟空格
      const tabWidth = 4 - (cursor.col % 4);
      cursor.index += 1;
      const take = Math.min(tabWidth, maxCols - consumed);
      cursor.col += take;
      cursor.virtualSpaces = tabWidth - take;
      consumed += take;
    } else {
      break;
    }
  }
  return consumed;
}

function peekMarkdownSpaces(
  line: string,
  cursor: MarkdownLineCursor,
): { spaces: number; blank: boolean } {
  const probe: MarkdownLineCursor = { ...cursor };
  const spaces = skipMarkdownSpaces(line, probe);
  return { spaces, blank: probe.index >= line.length };
}

function isThematicBreak(rest: string): boolean {
  return /^([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(rest);
}

type ParsedListMarker = {
  kind: ListMarkerKind;
  isOrdered: boolean;
  startNumber: number;
  blank: boolean;
  relIndent: number;
  afterMarker: MarkdownLineCursor;
};

function parseListMarker(line: string, cursor: MarkdownLineCursor): ParsedListMarker | null {
  const containerStartCol = cursor.col;
  const info = peekMarkdownSpaces(line, cursor);
  if (info.blank || info.spaces > 3) return null;
  const probe: MarkdownLineCursor = { ...cursor };
  skipMarkdownSpaces(line, probe, info.spaces);
  const rest = line.slice(probe.index);
  // CommonMark §4.1：分隔线优先于列表项（如 - - -）
  if (isThematicBreak(rest)) return null;
  const listMatch = /^([-+*]|\d{1,9}[.)])(?=$|[ \t])/.exec(rest);
  if (!listMatch) return null;
  const marker = listMatch[1]!;
  const isOrdered = marker.length > 1;
  const kind = (isOrdered ? marker[marker.length - 1] : marker) as ListMarkerKind;
  const startNumber = isOrdered ? Number(marker.slice(0, -1)) : 0;
  const markerEndCol = probe.col + marker.length;
  const afterMarker: MarkdownLineCursor = {
    index: probe.index + marker.length,
    col: markerEndCol,
    virtualSpaces: 0,
  };
  const after = peekMarkdownSpaces(line, afterMarker);
  let relIndent: number;
  if (after.blank) {
    // CommonMark §5.2 规则 3：空列表项的尾随空白不计入缩进，内容列固定为标记末尾 + 1
    relIndent = markerEndCol - containerStartCol + 1;
  } else {
    const padding = after.spaces >= 5 ? 1 : after.spaces;
    skipMarkdownSpaces(line, afterMarker, padding);
    relIndent = afterMarker.col - containerStartCol;
  }
  return { kind, isOrdered, startNumber, blank: after.blank, relIndent, afterMarker };
}

function startsInterruptingBlock(
  line: string,
  cursor: MarkdownLineCursor,
  siblingListKind?: ListMarkerKind,
): boolean {
  const info = peekMarkdownSpaces(line, cursor);
  if (info.blank || info.spaces > 3) return false;
  const probe: MarkdownLineCursor = { ...cursor };
  skipMarkdownSpaces(line, probe, info.spaces);
  const rest = line.slice(probe.index);
  if (rest[0] === ">") return true;
  if (/^#{1,6}(?:$|[ \t])/.test(rest)) return true;
  if (isThematicBreak(rest)) return true;
  const open = /^(`{3,}|~{3,})(.*)$/.exec(rest);
  if (open && (open[1]![0] === "~" || !open[2]!.includes("`"))) return true;
  const listItem = parseListMarker(line, cursor);
  if (listItem) {
    // 同级列表的后续项（含连续编号如 9.→10.、双空格、空项）必须优先识别为同级新项，而非懒续行
    if (siblingListKind !== undefined && listItem.kind === siblingListKind) return true;
    if (!listItem.blank && (!listItem.isOrdered || listItem.startNumber === 1)) return true;
  }
  return false;
}

function maskMarkdownBlocks(content: string, maskExplicitBlockquotes: boolean): string {
  const blank = (text: string) => text.replace(/[^\n]/g, " ");
  const containers: MarkdownContainer[] = [];
  let fence: { char: string; length: number; depth: number } | null = null;
  let inParagraph = false;
  const fenced = content
    .split("\n")
    .map((rawLine) => {
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      const cursor: MarkdownLineCursor = { index: 0, col: 0, virtualSpaces: 0 };
      let matched = 0;
      let isBlank = false;
      let hasExplicitBlockquote = false;
      for (const container of containers) {
        const info = peekMarkdownSpaces(line, cursor);
        if (container.kind === "blockquote") {
          if (info.spaces <= 3 && !info.blank) {
            const probe: MarkdownLineCursor = { ...cursor };
            skipMarkdownSpaces(line, probe, info.spaces);
            if (line[probe.index] === ">") {
              probe.index += 1;
              probe.col += 1;
              skipMarkdownSpaces(line, probe, 1);
              cursor.index = probe.index;
              cursor.col = probe.col;
              cursor.virtualSpaces = probe.virtualSpaces;
              matched += 1;
              hasExplicitBlockquote = true;
              continue;
            }
          }
          break;
        }
        if (info.blank) {
          if (container.emptyFirstLine) break;
          isBlank = true;
          matched += 1;
          continue;
        }
        if (info.spaces >= container.indent) {
          skipMarkdownSpaces(line, cursor, container.indent);
          container.emptyFirstLine = false;
          matched += 1;
          continue;
        }
        break;
      }
      if (peekMarkdownSpaces(line, cursor).blank) isBlank = true;
      const unmatched = containers[matched];
      const siblingListKind = unmatched?.kind === "list" ? unmatched.markerKind : undefined;
      if (matched < containers.length) {
        // CommonMark 懒惰段落续行：未遇空行、未在围栏内且不开启新块/同级列表项时保留外层容器栈
        if (
          !isBlank &&
          !fence &&
          inParagraph &&
          !startsInterruptingBlock(line, cursor, siblingListKind)
        ) {
          return maskExplicitBlockquotes && hasExplicitBlockquote
            ? " ".repeat(rawLine.length)
            : rawLine;
        }
        containers.length = matched;
        if (fence && fence.depth > matched) fence = null;
        inParagraph = false;
      }
      if (isBlank) {
        inParagraph = false;
        return fence || (maskExplicitBlockquotes && hasExplicitBlockquote)
          ? " ".repeat(rawLine.length)
          : rawLine;
      }
      if (fence) {
        const { spaces } = peekMarkdownSpaces(line, cursor);
        if (spaces <= 3) {
          const probe: MarkdownLineCursor = { ...cursor };
          skipMarkdownSpaces(line, probe, spaces);
          const rest = line.slice(probe.index);
          const close = /^(`{3,}|~{3,})[ \t]*$/.exec(rest);
          if (close && close[1]![0] === fence.char && close[1]!.length >= fence.length) {
            fence = null;
          }
        }
        return " ".repeat(rawLine.length);
      }
      while (true) {
        const info = peekMarkdownSpaces(line, cursor);
        if (info.blank || info.spaces > 3) break;
        const probe: MarkdownLineCursor = { ...cursor };
        skipMarkdownSpaces(line, probe, info.spaces);
        const rest = line.slice(probe.index);
        if (rest[0] === ">") {
          probe.index += 1;
          probe.col += 1;
          skipMarkdownSpaces(line, probe, 1);
          cursor.index = probe.index;
          cursor.col = probe.col;
          cursor.virtualSpaces = probe.virtualSpaces;
          containers.push({ kind: "blockquote" });
          hasExplicitBlockquote = true;
          inParagraph = false;
          continue;
        }
        if (isThematicBreak(rest)) {
          inParagraph = false;
          break;
        }
        const listItem = parseListMarker(line, cursor);
        if (listItem) {
          if (
            inParagraph &&
            (listItem.blank || (listItem.isOrdered && listItem.startNumber !== 1))
          ) {
            break;
          }
          cursor.index = listItem.afterMarker.index;
          cursor.col = listItem.afterMarker.col;
          cursor.virtualSpaces = listItem.afterMarker.virtualSpaces;
          containers.push({
            kind: "list",
            markerKind: listItem.kind,
            indent: listItem.relIndent,
            emptyFirstLine: listItem.blank,
          });
          inParagraph = false;
          if (listItem.blank) break;
          continue;
        }
        break;
      }
      const maskLine = () =>
        maskExplicitBlockquotes && hasExplicitBlockquote ? " ".repeat(rawLine.length) : rawLine;
      const leaf = peekMarkdownSpaces(line, cursor);
      if (leaf.blank) {
        inParagraph = false;
        return maskLine();
      }
      if (leaf.spaces >= 4 && !inParagraph) {
        return " ".repeat(rawLine.length);
      }
      if (leaf.spaces <= 3) {
        const probe: MarkdownLineCursor = { ...cursor };
        skipMarkdownSpaces(line, probe, leaf.spaces);
        const rest = line.slice(probe.index);
        const open = /^(`{3,}|~{3,})(.*)$/.exec(rest);
        // CommonMark §4.5：反引号围栏的信息串不能含反引号（避免把单行 ```code``` 当成围栏开头）
        if (open && (open[1]![0] === "~" || !open[2]!.includes("`"))) {
          fence = { char: open[1]![0]!, length: open[1]!.length, depth: containers.length };
          inParagraph = false;
          return " ".repeat(rawLine.length);
        }
        // CommonMark §4.2 / §4.3：ATX 标题、分隔线与非懒续行 Setext 标题下划线结束当前段落
        if (
          /^#{1,6}(?:$|[ \t])/.test(rest) ||
          isThematicBreak(rest) ||
          (inParagraph && /^(?:=+|-+)[ \t]*$/.test(rest))
        ) {
          inParagraph = false;
          return maskLine();
        }
      }
      inParagraph = true;
      return maskLine();
    })
    .join("\n");
  return fenced.replace(/(`+)(?!`)([\s\S]*?[^`])\1(?!`)/g, blank);
}

/**
 * 把 Markdown 代码（``` / ~~~ 代码块、缩进代码块、行内 `code`）替换成等长空白：代码里写的 @名字 是示例，不算提及。
 * 等长替换保留其余文字的位置。按 CommonMark §2.2 / §4.3 / §4.4 / §4.5 / §5.1 / §5.2 跟踪列表与引用容器相对缩进
 * 与 4 列 Tab 展开；未闭合的反引号按普通文字处理，未闭合的代码块延续到容器结束或文末。
 */
export function maskMarkdownCode(content: string): string {
  return maskMarkdownBlocks(content, false);
}

/** 成对的中文 / 弯引号：括起来的是举例或转述的原话 */
const quotePairs: Readonly<Record<string, string>> = { "「": "」", "『": "』", "“": "”", "‘": "’" };
const quoteOpeners = new Map(Object.entries(quotePairs).map(([open, close]) => [close, open]));

/**
 * 把「」『』“”‘’ 成对括起来的片段（含引号本身）替换成等长空白。
 * 引号只在同一段里配对（不跨空行）；没闭合的按普通文字处理，与反引号一致；嵌套的以最外层为准。
 * 多出来的右引号（如 it’s 的撇号）不影响配对。
 */
export function maskQuotePairs(content: string): string {
  const masked = content.split("");
  let open: Array<{ char: string; index: number }> = [];
  for (let index = 0; index < content.length; index += 1) {
    const char = content[index]!;
    if (char === "\n") {
      const next = content.indexOf("\n", index + 1);
      if (!content.slice(index + 1, next < 0 ? undefined : next).trim()) open = [];
    } else if (char in quotePairs) {
      open.push({ char, index });
    } else {
      const opener = quoteOpeners.get(char);
      let at = opener ? open.length - 1 : -1;
      while (at >= 0 && open[at]!.char !== opener) at -= 1;
      if (at < 0) continue;
      for (let cursor = open[at]!.index; cursor <= index; cursor += 1) {
        if (masked[cursor] !== "\n") masked[cursor] = " ";
      }
      open = open.slice(0, at);
    }
  }
  return masked.join("");
}

/**
 * 把不算提及的部分替换成等长空白：Markdown 引用行（行首 >，是在转述别人的话）和成对引号里的片段。
 * 引用行先遮，里面的引号不会和外面的配对。
 */
export function maskQuotedText(content: string): string {
  return maskQuotePairs(content.replace(/^[ \t]{0,3}>[^\n]*/gm, (line) => " ".repeat(line.length)));
}

/** 代码、显式引用行（含列表内 > 引用块）与成对引号里写的 @名字 是举例或转述，都不算提及 */
export function maskNonMentionText(content: string): string {
  return maskQuotePairs(maskMarkdownBlocks(content, true));
}

export const MENTION_MAX_LENGTH = 32;

export type MentionMatch = {
  /** '@' 在输入文本中的起始偏移（UTF-16） */
  index: number;
  /** 整个提及片段（含 '@'，不含末尾句点）的长度 */
  length: number;
  /** 去掉 '@' 和末尾句点后的用户名 */
  username: string;
};

/** @ 前紧贴 ASCII 字母数字、下划线或点时是邮箱等，不算提及；中文后直接 @ 算 */
const mentionTokenPattern = /(?<![A-Za-z0-9_.])@([\p{L}\p{N}_.-]+)/gu;

/** 名字里可以有点（如 gpt-5.5），但末尾的点是句号或省略号（thanks @codex.），不算名字的一部分 */
export function stripTrailingMentionDots(token: string): string {
  return token.replace(/\.+$/, "");
}

function normalizeKnownDotNames(knownNames?: Iterable<string>): Set<string> | undefined {
  if (!knownNames) return undefined;
  let set: Set<string> | undefined;
  for (const name of knownNames) {
    if (name.endsWith(".") && stripTrailingMentionDots(name).length > 0) {
      set ??= new Set();
      set.add(name.toLocaleLowerCase());
    }
  }
  return set;
}

/**
 * 剥离 @token 末尾的句点；若房间里真实存在以句点结尾的历史成员名（如 worker.），
 * 按最长匹配优先保留该历史成员名，与 @superhive/protocol 逐字一致。
 */
export function resolveMentionToken(token: string, knownDotNames?: ReadonlySet<string>): string {
  if (knownDotNames && knownDotNames.size > 0 && token.endsWith(".")) {
    let candidate = token;
    while (candidate.endsWith(".")) {
      if (
        candidate.length <= MENTION_MAX_LENGTH &&
        knownDotNames.has(candidate.toLocaleLowerCase())
      ) {
        return candidate;
      }
      candidate = candidate.slice(0, -1);
    }
  }
  return stripTrailingMentionDots(token);
}

/**
 * 在已经遮掉代码/引号/引用行的文本里找出所有合法 @提及 的位置与用户名。
 * 与 @superhive/protocol 的 matchMentionTokens / matchMentions / parseMentions 逐字一致。
 */
export function matchMentionTokens(masked: string, knownNames?: Iterable<string>): MentionMatch[] {
  const knownDotNames = normalizeKnownDotNames(knownNames);
  const matches: MentionMatch[] = [];
  for (const match of masked.matchAll(mentionTokenPattern)) {
    const username = resolveMentionToken(match[1]!, knownDotNames);
    if (!username || username.length > MENTION_MAX_LENGTH) continue;
    matches.push({ index: match.index, length: 1 + username.length, username });
  }
  return matches;
}

export function matchMentions(content: string, knownNames?: Iterable<string>): MentionMatch[] {
  return matchMentionTokens(maskNonMentionText(content), knownNames);
}

export function parseMentions(content: string, knownNames?: Iterable<string>): string[] {
  const mentions = new Map<string, string>();
  for (const { username } of matchMentions(content, knownNames)) {
    const key = username.toLocaleLowerCase();
    if (!mentions.has(key)) {
      mentions.set(key, username);
    }
  }
  return [...mentions.values()];
}
