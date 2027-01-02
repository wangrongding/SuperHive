import { useLayoutEffect, useRef, useState } from "react";
import { Icon } from "./app-icons";
import { Button } from "./button";
import { Checkbox } from "./checkbox";
import { Disclosure } from "./disclosure";
import {
  contributionIssue,
  SUPERHIVE_REPOSITORY,
  type FeedbackFields,
  type FeedbackSectionId,
} from "./feedback";
import { t } from "./i18n";
import { Input, TextArea } from "./input";
import { Select, type SelectOption } from "./select";
import { Tooltip } from "./tooltip";
import { revealInList } from "./ui-utils";
import type { DiagnosticBlock } from "./use-feedback-diagnostics";

export function ReportFields({
  fields,
  update,
  titleRef,
}: {
  fields: FeedbackFields;
  update: (patch: Partial<FeedbackFields>) => void;
  titleRef: React.RefObject<HTMLInputElement | null>;
}) {
  const bug = fields.type === "bug";
  const [detailsOpen, setDetailsOpen] = useState(
    Boolean(fields.steps || fields.expected || fields.actual),
  );
  return (
    <div className="feedback-fields">
      <label>
        {t("标题")}
        <Input
          ref={titleRef}
          required
          value={fields.title}
          maxLength={180}
          placeholder={bug ? t("一句话概括问题") : t("希望新增或改进什么？")}
          onChange={(event) => update({ title: event.target.value })}
        />
      </label>
      <label>
        {t("描述")}
        <TextArea
          required
          value={fields.description}
          rows={5}
          maxLength={20_000}
          placeholder={
            bug ? t("你做了什么？遇到了什么问题？") : t("你想完成什么？现在有什么不方便？")
          }
          onChange={(event) => update({ description: event.target.value })}
        />
      </label>
      {bug && (
        <Disclosure
          className="feedback-details"
          summary={t("复现步骤与结果（可选）")}
          open={detailsOpen}
          onToggle={(event) => setDetailsOpen(event.currentTarget.open)}
        >
          <label>
            {t("复现步骤")}
            <TextArea
              value={fields.steps}
              rows={2}
              maxLength={10_000}
              onChange={(event) => update({ steps: event.target.value })}
            />
          </label>
          <div className="feedback-pair">
            <label>
              {t("期望结果")}
              <TextArea
                value={fields.expected}
                rows={2}
                maxLength={5_000}
                onChange={(event) => update({ expected: event.target.value })}
              />
            </label>
            <label>
              {t("实际结果")}
              <TextArea
                value={fields.actual}
                rows={2}
                maxLength={5_000}
                onChange={(event) => update({ actual: event.target.value })}
              />
            </label>
          </div>
        </Disclosure>
      )}
    </div>
  );
}

export type Assignment = { agentId: string; directory: string; issue: string };

export function ContributionFields({
  assignment,
  update,
  options,
  problem,
}: {
  assignment: Assignment;
  update: (patch: Partial<Assignment>) => void;
  options: SelectOption[];
  problem: string;
}) {
  const { agentId, directory, issue } = assignment;
  const invalidIssue = Boolean(issue.trim() && !contributionIssue(issue));
  return (
    <section className="feedback-contribute" aria-label={t("让我的 Agent 来修")}>
      <p className="feedback-hint">
        <Icon name="users" size={16} />
        {t("任务和目录会以你的名义发到当前房间。推送代码或创建 PR 前，Agent 会请你确认。")}
      </p>
      {problem && (
        <p className="feedback-warning" role="alert">
          {problem}
        </p>
      )}
      {options.length > 0 && (
        <>
          <div className="feedback-pair">
            <div className="feedback-field" role="group" aria-labelledby="feedback-agent-label">
              <span id="feedback-agent-label">{t("本机 Agent")}</span>
              <Select
                value={options.some((item) => item.value === agentId) ? agentId : ""}
                options={options}
                onChange={(value) => update({ agentId: value })}
                placeholder={t("选择 Agent")}
                aria-labelledby="feedback-agent-label"
                refocusOnDialogBackground
                invalid={Boolean(problem && agentId)}
              />
            </div>
            <label>
              {t("贡献目录")}
              <Input
                value={directory}
                required
                maxLength={1_000}
                onChange={(event) => update({ directory: event.target.value })}
                placeholder={t("用于克隆或更新 SuperHive 的专用目录")}
              />
            </label>
          </div>
          <label>
            {t("关联 issue（可选）")}
            <Input
              type="url"
              value={issue}
              invalid={invalidIssue}
              aria-describedby={invalidIssue ? "feedback-issue-error" : undefined}
              onChange={(event) => update({ issue: event.target.value })}
              placeholder={`${SUPERHIVE_REPOSITORY}/issues/123`}
            />
          </label>
          {invalidIssue && (
            <p className="feedback-warning" role="alert" id="feedback-issue-error">
              {t("请填写 SuperHive 仓库中已提交的 issue 链接。")}
            </p>
          )}
        </>
      )}
    </section>
  );
}

type Selection = ReadonlySet<FeedbackSectionId>;

export function DiagnosticList({
  sections,
  checked,
  onChange,
  fromTarget,
}: {
  sections: DiagnosticBlock[];
  checked: Selection;
  onChange: (next: Selection) => void;
  fromTarget: boolean;
}) {
  const [expanded, setExpanded] = useState<Selection>(
    () => new Set(fromTarget ? ["invocation", "agent"] : []),
  );
  const reveal = useRef<HTMLLIElement | null>(null);
  useLayoutEffect(() => {
    const row = reveal.current;
    if (row) revealInList(row.parentElement, row);
    reveal.current = null;
  }, [expanded]);
  function toggle(selection: Selection, id: FeedbackSectionId) {
    const next = new Set(selection);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  }
  const selectable = sections.filter(
    (section) => section.loading || (section.text && !section.retry),
  );
  const count = selectable.filter(({ id }) => checked.has(id)).length;
  return (
    <section className="feedback-diagnostics" aria-label={t("诊断信息")}>
      <div className="feedback-diagnostics-heading">
        <h3>
          {t("诊断信息")}{" "}
          <span>
            {count}/{selectable.length}
          </span>
        </h3>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => onChange(count ? new Set() : new Set(selectable.map(({ id }) => id)))}
        >
          {count ? t("全部取消") : t("全选")}
        </Button>
      </div>
      <ul className="feedback-blocks">
        {sections.map((section) => {
          const { id, title, text, loading, retry, empty } = section;
          const open = expanded.has(id);
          const contentId = `feedback-block-${id}`;
          const unavailable = retry || (!loading && empty);
          return (
            <li key={id} className="feedback-block">
              <div className="feedback-block-head">
                {unavailable ? (
                  <span className="feedback-unavailable">{title}</span>
                ) : (
                  <label className="feedback-check">
                    <Checkbox
                      checked={checked.has(id)}
                      onChange={() => onChange(toggle(checked, id))}
                    />
                    {title}
                  </label>
                )}
                {loading ? (
                  <small>{loading}</small>
                ) : retry ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    tone="danger"
                    onClick={(event) => {
                      event.currentTarget
                        .closest<HTMLElement>('[role="dialog"]')
                        ?.focus({ preventScroll: true });
                      retry();
                    }}
                  >
                    <Icon name="refresh" size={13} />
                    {t("读取失败，重试")}
                  </Button>
                ) : empty ? (
                  <small>{empty}</small>
                ) : (
                  <Tooltip content={open ? t("收起{0}", { 0: title }) : t("查看{0}", { 0: title })}>
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-expanded={open}
                      aria-label={open ? t("收起{0}", { 0: title }) : t("查看{0}", { 0: title })}
                      aria-controls={open ? contentId : undefined}
                      onClick={(event) => {
                        reveal.current = event.currentTarget.closest("li");
                        setExpanded(toggle(expanded, id));
                      }}
                    >
                      {open ? t("收起") : t("查看")}
                    </Button>
                  </Tooltip>
                )}
              </div>
              {open && !loading && !unavailable && (
                <BlockText id={contentId} code={Boolean(section.code)} text={text} />
              )}
            </li>
          );
        })}
      </ul>
      <p className="feedback-hint">
        <Icon name="shield" size={16} />
        {t("仅附上勾选项，请核对脱敏结果。")}
      </p>
    </section>
  );
}

/** 日志展开时先停在最后几行，那里通常有报错。 */
function BlockText({ id, code, text }: { id: string; code: boolean; text: string }) {
  const ref = useRef<HTMLPreElement>(null);
  useLayoutEffect(() => {
    if (code && ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [code]);
  return (
    <pre ref={ref} id={id} className={code ? "feedback-log" : undefined}>
      {text}
    </pre>
  );
}
