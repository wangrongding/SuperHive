import { Editor, Extension, type AnyExtension } from "@tiptap/core";
import { Code } from "@tiptap/extension-code";
import { Placeholder } from "@tiptap/extensions";
import { Markdown } from "@tiptap/markdown";
import { Marked, Tokenizer, type Tokens } from "marked";
import { HardBreak } from "@tiptap/extension-hard-break";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import { TableKit } from "@tiptap/extension-table";
import StarterKit from "@tiptap/starter-kit";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { Mark, type Node as ProseNode } from "@tiptap/pm/model";
import { maskQuotedText, matchMentionTokens } from "./mention-mask";

/**
 * 输入框里写的就是要发出去的 Markdown，不做「防误解析」的转义：
 * 默认的序列化会把 rd_x 写成 rd\_x、把 < 写成 &lt;，@rd-claude_2 这种提及就被拆坏了。
 * 换行和消息展示（remark-breaks）一致：单个换行就是换行。
 */
const PlainMarkdownText = Extension.create({
  name: "plainMarkdownText",
  // 排在 Markdown 扩展之后执行（它在 onBeforeCreate 里才建好 editor.markdown）
  priority: 10,
  onBeforeCreate() {
    const manager = this.editor.markdown as unknown as {
      encodeTextForMarkdown: (text: string) => string;
    };
    if (manager) manager.encodeTextForMarkdown = (text: string) => text;
  },
});

/**
 * 解析和导出要对称：导出不转义，解析时就不能吃掉原文里的东西。
 * - 消息展示不渲染 HTML，所以 <div>、<br> 这类写法在输入框里也只是普通文字，不然翻历史、粘贴时会被吞掉；
 * - 反斜杠原样保留（C:\Users\rd\_x、正则 \d+\.），不当成转义去掉；
 * - &amp;、&lt; 原样保留（编辑器会把文字里的实体解码，先把 & 写成 &amp; 抵消掉）；
 * - 只有 ~~ 才是删除线，「价格 ~100~200 元」不变。
 */
function createMarked() {
  const instance = new Marked({ gfm: true, breaks: true });
  instance.use({
    tokenizer: {
      html(source) {
        const token = Tokenizer.prototype.html.call(this, source) as Tokens.HTML | undefined;
        if (!token) return undefined;
        const text = token.raw.replace(/\n+$/, "");
        const paragraph = {
          type: "paragraph",
          raw: token.raw,
          text,
          tokens: this.lexer.inline(text),
        };
        return paragraph as unknown as Tokens.HTML;
      },
      escape(source) {
        const token = Tokenizer.prototype.escape.call(this, source) as Tokens.Escape | undefined;
        if (!token) return undefined;
        return { ...token, text: token.raw };
      },
      inlineText(source) {
        const token = Tokenizer.prototype.inlineText.call(this, source) as Tokens.Text | undefined;
        if (!token) return undefined;
        return { ...token, text: token.text.replace(/&/g, "&amp;") };
      },
      del(source, maskedSource, previousCharacter) {
        const token = Tokenizer.prototype.del.call(
          this,
          source,
          maskedSource,
          previousCharacter,
        ) as Tokens.Del | undefined;
        if (!token) return undefined;
        if (token.raw.startsWith("~~")) return token;
        return { type: "text", raw: "~", text: "~" } as unknown as Tokens.Del;
      },
      tag(source) {
        const token = Tokenizer.prototype.tag.call(this, source) as Tokens.Tag | undefined;
        if (!token) return undefined;
        return { type: "text", raw: token.raw, text: token.raw } as unknown as Tokens.Tag;
      },
    },
  });
  return instance;
}

const mentionHighlightKey = new PluginKey("mentionHighlight");

/**
 * 按段落找 @：一段里的文字连起来遮掉引号，引号才能跨加粗、链接配对；
 * 再按连续相同 inline mark 分段匹配提及，避免跨加粗/斜体等格式边界拼出服务端不会唤醒的名字
 * （例如 @gpt-5.**5** 只高亮 @gpt-5，**@codex** 仍完整高亮 @codex）。
 * 行内代码、换行等占同样宽度，下标就是段内位置。
 */
function mentionDecorations(doc: ProseNode, knownNames?: Iterable<string>): DecorationSet {
  const decorations: Decoration[] = [];
  doc.descendants((node, position) => {
    if (node.type.name === "blockquote") return false;
    if (!node.isTextblock) return true;
    if (node.type.spec.code) return false;
    let text = "";
    const runs: Array<{ start: number; end: number; marks: readonly Mark[] }> = [];
    let offset = 0;
    node.forEach((child) => {
      const size = child.nodeSize;
      if (child.isText && !child.marks.some((mark) => mark.type.spec.code)) {
        text += child.text;
        const previous = runs[runs.length - 1];
        if (previous && previous.end === offset && Mark.sameSet(previous.marks, child.marks)) {
          previous.end = offset + size;
        } else {
          runs.push({ start: offset, end: offset + size, marks: child.marks });
        }
      } else if (child.type.name === "hardBreak") {
        text += "\n";
      } else {
        text += " ".repeat(size);
      }
      offset += size;
    });
    const masked = maskQuotedText(text);
    for (const run of runs) {
      for (const match of matchMentionTokens(masked.slice(run.start, run.end), knownNames)) {
        const from = position + 1 + run.start + match.index;
        decorations.push(
          Decoration.inline(from, from + match.length, { class: "composer-mention" }),
        );
      }
    }
    return false;
  });
  return DecorationSet.create(doc, decorations);
}

/** 房间成员里的历史带点名字变化时，重新计算富文本中的 @提及 高亮 */
export function refreshMentionHighlights(editor: Editor): void {
  editor.view.dispatch(editor.state.tr.setMeta(mentionHighlightKey, true));
}

/** 给正文里的 @成员 上色，和发出去后的样子一致 */
function createMentionHighlight(knownNames?: () => Iterable<string> | undefined) {
  return Extension.create({
    name: "mentionHighlight",
    addProseMirrorPlugins() {
      return [
        new Plugin({
          key: mentionHighlightKey,
          state: {
            init: (_, state) => mentionDecorations(state.doc, knownNames?.()),
            apply: (transaction, current) =>
              transaction.docChanged || transaction.getMeta(mentionHighlightKey)
                ? mentionDecorations(transaction.doc, knownNames?.())
                : current,
          },
          props: {
            decorations(state) {
              return mentionHighlightKey.getState(state) as DecorationSet;
            },
          },
        }),
      ];
    },
  });
}

/**
 * 粘贴时只把写明协议或以 www. 开头的识别成链接。默认连 div.chat、config.app 这种
 * 类名、文件名也当网址（.chat、.app 都是真域名），粘进来就成了 [div.chat](http://div.chat)
 */
function isExplicitUrl(url: string): boolean {
  return /^(?:https?:\/\/|mailto:|www\.)/i.test(url);
}

/**
 * 行内代码能套在加粗、斜体、删除线、链接里，和 Markdown、消息展示一致（**`x`**、[`x`](url)）。
 * 自带的行内代码和别的格式互斥：粘贴这种 Markdown 时校验不过直接抛错，整段粘不进来；
 * 翻历史、引用回复不校验，却留下互斥的格式，*`x`* 导出成 `*x*`。
 * 优先级比其它格式（默认 100）低、不看在列表里的位置：导出时代码总在最里层，* 和 ~~ 不会被包进反引号。
 */
const InlineCode = Code.extend({ excludes: "code", priority: 99 });

export function richComposerExtensions(
  placeholder: () => string,
  knownNames?: () => Iterable<string> | undefined,
): AnyExtension[] {
  return [
    StarterKit.configure({
      // 链接只在发出去后可点；输入框里点链接会跳走，正在写的内容就丢了
      link: {
        openOnClick: false,
        autolink: false,
        linkOnPaste: true,
        shouldAutoLink: isExplicitUrl,
      },
      hardBreak: false,
      // Markdown 没有下划线
      underline: false,
      undoRedo: { depth: 200 },
      trailingNode: false,
      code: false,
    }),
    InlineCode,
    HardBreak.extend({
      renderMarkdown: () => "\n",
      // Shift+Enter 在 RichComposer 里统一处理（代码块、列表里另有行为）
      addKeyboardShortcuts: () => ({}),
    }).configure({ keepMarks: true }),
    TableKit.configure({ table: { resizable: false } }),
    TaskList,
    TaskItem.configure({ nested: true }),
    Placeholder.configure({ placeholder }),
    Markdown.configure({ marked: createMarked() as never }),
    PlainMarkdownText,
    createMentionHighlight(knownNames),
  ];
}

/** 编辑器内容转成要发送的 Markdown：块之间空一行，去掉末尾多余的换行 */
export function editorMarkdown(editor: Editor): string {
  if (editor.isEmpty) return "";
  return editor.getMarkdown().replace(/^\n+|\n+$/g, "");
}
