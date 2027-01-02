import { useMemo, useRef } from "react";
import { Button } from "../button";
import { t } from "../i18n";
import { TextArea } from "../input";
import { Tooltip } from "../tooltip";
import {
  VOICE_HOTWORD_LIMIT,
  VOICE_HOTWORDS_RAW_MAX,
  parseCustomVoiceHotwords,
} from "./voice-hotwords";
import { setVoiceHotwordsRaw, useVoiceHotwordsRaw } from "./voice-hotwords-preference";

const PREVIEW_MAX = 5;
const TERM_PREVIEW_CHARS = 48;

function truncateTerm(term: string): string {
  const chars = [...term];
  return chars.length > TERM_PREVIEW_CHARS
    ? `${chars.slice(0, TERM_PREVIEW_CHARS).join("")}…`
    : term;
}

function formatTermPreview(items: readonly string[]): string {
  const shown = items.slice(0, PREVIEW_MAX).map(truncateTerm).join(", ");
  return items.length > PREVIEW_MAX ? `${shown}…` : shown;
}

/** 设置「聊天与输入」里的自定义语音热词：即时保存在当前浏览器，下次录音最优先采用 */
export function VoiceHotwordsSetting() {
  const raw = useVoiceHotwordsRaw();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const parsed = useMemo(() => parseCustomVoiceHotwords(raw), [raw]);
  const hasInput = raw.trim().length > 0;
  const allTooShort =
    parsed.skipped.length > 0 && parsed.skipped.every((item) => item.reason === "too-short");
  const allTooManyWords =
    parsed.skipped.length > 0 && parsed.skipped.every((item) => item.reason === "too-many-words");
  const usesMultiWordSlots = parsed.estimatedSlots !== parsed.active.length;
  const hasMultiWord =
    usesMultiWordSlots ||
    parsed.active.some((item) => item.includes(" ")) ||
    parsed.overflow.some((item) => item.includes(" "));

  const describedBy = [
    "settings-voice-hotwords-hint",
    "settings-voice-hotwords-status",
    parsed.overflow.length > 0 ? "settings-voice-hotwords-overflow" : "",
    parsed.skipped.length > 0 ? "settings-voice-hotwords-skipped" : "",
  ]
    .filter(Boolean)
    .join(" ");

  function clear() {
    setVoiceHotwordsRaw("");
    textareaRef.current?.focus();
  }

  const ruleTooltip = t(
    "自定义热词权重最高，每条最多 2 个词（双词专名占 2–3 个热词位），其余名额依次由房间名、成员名、近期高频词和常用开发词补足，在句末停顿补全时生效。",
  );

  return (
    <div className="settings-group divided voice-hotwords-settings" id="settings-voice-hotwords">
      <div className="settings-section-heading voice-hotwords-heading">
        <div>
          <h4 id="settings-voice-hotwords-label">{t("语音输入热词")}</h4>
          <p id="settings-voice-hotwords-hint">
            {t("填写常说的专有名词、项目代号或人名，每行或用逗号隔开，语音识别时最优先采用。")}
          </p>
        </div>
        {raw.length > 0 && (
          <Button size="sm" variant="ghost" onClick={clear}>
            {t("清空")}
          </Button>
        )}
      </div>
      <TextArea
        ref={textareaRef}
        id="settings-voice-hotwords-input"
        aria-labelledby="settings-voice-hotwords-label"
        aria-describedby={describedBy}
        rows={4}
        maxLength={VOICE_HOTWORDS_RAW_MAX}
        spellCheck={false}
        placeholder={t("例如：SuperHive、多维表格、Claude Code")}
        value={raw}
        onChange={(event) => setVoiceHotwordsRaw(event.target.value)}
      />
      <div className="voice-hotwords-meta" id="settings-voice-hotwords-status">
        <Tooltip content={ruleTooltip}>
          {hasInput ? (
            <span
              className={`settings-note voice-hotwords-count${
                parsed.overflow.length > 0 ? " warning" : ""
              }`}
            >
              {usesMultiWordSlots
                ? t("已生效 {0} 条（占 {1} / {2} 位）", {
                    0: parsed.active.length,
                    1: parsed.estimatedSlots,
                    2: VOICE_HOTWORD_LIMIT,
                  })
                : t("已生效 {0} / {1} 条", { 0: parsed.active.length, 1: VOICE_HOTWORD_LIMIT })}
            </span>
          ) : (
            <span className="settings-note">
              {t("未填写时自动使用房间上下文与常用开发词；仅 3 字及以上词条生效。")}
            </span>
          )}
        </Tooltip>
      </div>
      {parsed.overflow.length > 0 && (
        <p id="settings-voice-hotwords-overflow" className="settings-note warning" role="status">
          {hasMultiWord
            ? t("超出 {0} 个热词位（双词专名占 2–3 位），以下 {1} 条未生效：{2}", {
                0: VOICE_HOTWORD_LIMIT,
                1: parsed.overflow.length,
                2: formatTermPreview(parsed.overflow),
              })
            : t("超出 {0} 条上限，以下 {1} 条未生效：{2}", {
                0: VOICE_HOTWORD_LIMIT,
                1: parsed.overflow.length,
                2: formatTermPreview(parsed.overflow),
              })}
        </p>
      )}
      {parsed.skipped.length > 0 && (
        <p id="settings-voice-hotwords-skipped" className="settings-note warning" role="status">
          {allTooShort
            ? t("已跳过 {0} 条（需至少 3 字，当前模型不支持）：{1}", {
                0: parsed.skipped.length,
                1: formatTermPreview(parsed.skipped.map((item) => item.text)),
              })
            : allTooManyWords
              ? t("已跳过 {0} 条（每条最多 2 个空格分词，多词请用换行或逗号隔开）：{1}", {
                  0: parsed.skipped.length,
                  1: formatTermPreview(parsed.skipped.map((item) => item.text)),
                })
              : t(
                  "已跳过 {0} 条（每条 1–2 词、每词 3–32 字，不含 _ / . 等符号且数字不超过 2 位）：{1}",
                  {
                    0: parsed.skipped.length,
                    1: formatTermPreview(parsed.skipped.map((item) => item.text)),
                  },
                )}
        </p>
      )}
    </div>
  );
}
