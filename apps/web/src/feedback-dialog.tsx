import { useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import { AppDialog } from "./app-dialog";
import { Icon } from "./app-icons";
import { Button, buttonClass } from "./button";
import { copyTextToClipboard } from "./clipboard";
import { confirmAction } from "./confirm-dialog";
import { DocsLink } from "./docs-link";
import {
  buildContributionTask,
  buildFeedbackReport,
  composeDiagnostics,
  contributionAgents,
  contributionIssue,
  feedbackIssueLink,
  SUPERHIVE_REPOSITORY,
  type FeedbackFields,
  type FeedbackReport,
  type FeedbackSectionId,
  type FeedbackType,
} from "./feedback";
import {
  ContributionFields,
  DiagnosticList,
  ReportFields,
  type Assignment,
} from "./feedback-editor";
import { t } from "./i18n";
import { TextArea } from "./input";
import { Segmented } from "./segmented";
import { Tooltip } from "./tooltip";
import { useFeedbackDiagnostics, type FeedbackSource } from "./use-feedback-diagnostics";
import "./styles/feedback.css";

type Props = FeedbackSource & {
  prefillIncident?: boolean;
  startContributing?: boolean | undefined;
  canContribute: boolean;
  roomId?: string;
  onContribute: (agent: string, task: string) => Promise<boolean>;
  onClose: () => void;
};

type Review = {
  report: FeedbackReport;
  partial: boolean;
  task?: { agent: string; body: string };
  openingClick?: Pick<MouseEvent, "timeStamp" | "clientX" | "clientY">;
};

type Result = { kind: "error" | "copied" | "opened" | "sent" | "unconfirmed"; text: string };

export function FeedbackDialog(props: Props) {
  const {
    local,
    participants,
    recentIncident,
    prefillIncident,
    canContribute,
    onClose,
    onContribute,
  } = props;
  const { sections, prefill, incident } = useFeedbackDiagnostics(props);
  const [initial] = useState<FeedbackFields>(() => ({
    type: "bug",
    title: prefill?.title ?? (prefillIncident ? (incident?.title ?? "") : ""),
    description:
      prefill?.description ??
      (prefillIncident && recentIncident
        ? t("SuperHive 记录了一次 {0} 故障，请协助复现和排查。", { 0: recentIncident.source })
        : ""),
    steps: "",
    expected: "",
    actual: "",
  }));
  const [fields, setFields] = useState(initial);
  // 功能建议默认不带故障信息。两种反馈分别记住选择，未主动选择时不附故障单摘要。
  const [selection, setSelection] = useState<Record<FeedbackType, ReadonlySet<FeedbackSectionId>>>(
    () => ({
      bug: new Set(["invocation", "agent", "logs", "failures", "runtimes", "environment"]),
      feature: new Set(),
    }),
  );
  const checked = selection[fields.type];
  const [contributing, setContributing] = useState(props.startContributing ?? false);
  const [assignment, setAssignment] = useState<Assignment>({
    agentId: "",
    directory: "",
    issue: "",
  });
  const [roomId] = useState(props.roomId);
  const { agentId, directory, issue } = assignment;
  const [review, setReview] = useState<Review>();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result>();
  const sent = result?.kind === "sent" || result?.kind === "unconfirmed";
  const lock = useRef(false);
  const titleRef = useRef<HTMLInputElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const previewText = useRef<HTMLTextAreaElement>(null);

  const eligible = canContribute ? contributionAgents(local.agents, participants) : [];
  // 下拉框按本机 ID 选择，发到房间时再核对预览中的名字，避免同名替换或改名时误派。
  const agent = eligible.find((item) => item.id === agentId)?.name;
  const options = canContribute
    ? local.agents.flatMap((item) => {
        const member = participants.find(
          (person) => person.type === "agent" && !person.access && person.username === item.name,
        );
        if (!member) return [];
        const available = eligible.includes(item);
        const tag = !available
          ? item.access === "read-only"
            ? t("只读")
            : t("离线")
          : member.status === "busy" || item.busy
            ? t("忙碌")
            : t("在线");
        return [
          {
            value: item.id,
            label: item.name,
            disabled: !available,
            tag,
            ...(!available && {
              disabledReason:
                item.access === "read-only"
                  ? t("{0} 只有读取权限，不能修改代码。", { 0: item.name })
                  : t("{0} 已离线。", { 0: item.name }),
            }),
          },
        ];
      })
    : [];
  const problem = !canContribute
    ? t("只有在本机打开房间的房主才能派发任务。")
    : roomId !== props.roomId
      ? t("房间已切换，请在原房间重新打开反馈。")
      : !eligible.length
        ? t("当前房间没有可用的本机 Agent。请先接入可写的 Agent。")
        : (agentId && !agent) || (review?.task && review.task.agent !== agent)
          ? t("这个 Agent 已不可用，请重新选择。")
          : "";
  const required =
    !fields.title.trim() || !fields.description.trim() ? t("请填写标题和描述。") : "";
  const reason = contributing
    ? problem ||
      required ||
      (!agent || !directory.trim()
        ? t("请选择 Agent 并填写贡献目录。")
        : issue.trim() && !contributionIssue(issue)
          ? t("请检查关联的 issue 链接。")
          : "")
    : required;

  // 切页后的第一个按键仍交给面板。不要在初次挂载时抢走 AppDialog 记录的入口焦点。
  const page = sent ? "done" : review ? "review" : contributing ? "agent" : "edit";
  const previousPage = useRef(page);
  useLayoutEffect(() => {
    if (previousPage.current === page) return;
    previousPage.current = page;
    if (body.current) body.current.scrollTop = 0;
    dialog.current?.focus({ preventScroll: true });
  }, [page]);

  async function close() {
    const dirty =
      fields.title !== initial.title ||
      fields.description !== initial.description ||
      fields.steps ||
      fields.expected ||
      fields.actual ||
      directory ||
      issue;
    // 遮罩本身也是按钮，取消放弃时不要把焦点还给遮罩。
    if (!dialog.current?.contains(document.activeElement))
      dialog.current?.focus({ preventScroll: true });
    if (busy && contributing) {
      if (
        !(await confirmAction({
          title: t("任务正在发送，仍要关闭？"),
          message: t("关闭不会取消发送。请到房间核对，避免重复派发。"),
          confirmLabel: t("仍要关闭"),
          fallbackFocus: dialog.current,
        }))
      )
        return;
    } else if (dirty && !sent && result?.kind !== "copied" && result?.kind !== "opened") {
      if (
        !(await confirmAction({
          title: t("放弃这份反馈？"),
          message: t("关闭后，填写的内容将丢失。"),
          confirmLabel: t("放弃并关闭"),
          cancelLabel: t("继续填写"),
          danger: true,
          fallbackFocus: dialog.current,
        }))
      )
        return;
    }
    onClose();
  }

  function preview(event: MouseEvent) {
    if (reason) return;
    const selected = sections.filter((item) => checked.has(item.id));
    const ready = selected.filter((item) => !item.loading && !item.retry && item.text);
    const report = buildFeedbackReport(
      fields,
      composeDiagnostics(ready.filter((item) => item.id !== "incident")),
      ready.find((item) => item.id === "incident")?.text,
    );
    // 源数据继续加载或刷新也不能改变用户已经看到的正文、目标目录或任务。
    setReview({
      report,
      partial: selected.some((item) => item.loading || item.retry),
      ...(event.detail > 0
        ? {
            openingClick: {
              timeStamp: event.timeStamp,
              clientX: event.clientX,
              clientY: event.clientY,
            },
          }
        : {}),
      ...(contributing && agent
        ? { task: { agent, body: buildContributionTask(report, directory, issue) } }
        : {}),
    });
  }

  // 手机上预览和确认会落在相同的位置，不能让进入预览的连点顺手把任务发出去。
  function guardDoubleClick(event: MouseEvent) {
    const first = review?.openingClick;
    if (
      first &&
      event.detail > 0 &&
      event.timeStamp - first.timeStamp < 400 &&
      Math.hypot(event.clientX - first.clientX, event.clientY - first.clientY) < 12
    ) {
      event.preventDefault();
      event.stopPropagation();
      dialog.current?.focus({ preventScroll: true });
    }
  }

  function back() {
    if (lock.current || sent) return;
    setReview(undefined);
    setResult(undefined);
  }

  const link = review && !review.task ? feedbackIssueLink(review.report) : undefined;
  async function copy() {
    if (lock.current || !review) return;
    lock.current = true;
    setBusy(true);
    try {
      await copyTextToClipboard(review.report.body);
      setResult({
        kind: "copied",
        text: link?.needsClipboard
          ? t("正文较长，已复制。请在 GitHub 的「描述」中粘贴。")
          : t("正文已复制。"),
      });
    } catch {
      previewText.current?.focus({ preventScroll: true });
      previewText.current?.select();
      setResult({ kind: "error", text: t("无法自动复制。正文已选中，请手动复制。") });
    } finally {
      setBusy(false);
      lock.current = false;
    }
  }

  function openGitHub() {
    if (!link || link.needsClipboard || lock.current) return;
    try {
      window.open(link.url, "_blank", "noopener,noreferrer");
      setResult({
        kind: "opened",
        text: t("请在 GitHub 确认提交。若页面未打开，请使用备用链接。"),
      });
    } catch {
      setResult({ kind: "error", text: t("打开失败，请使用备用链接。") });
    }
  }

  async function contribute() {
    if (lock.current || sent || problem || !agent || !review?.task) return;
    lock.current = true;
    setBusy(true);
    setResult(undefined);
    try {
      const confirmed = await onContribute(agent, review.task.body);
      setResult(
        confirmed
          ? { kind: "sent", text: t("任务已保存到房间，将按队列交给 Agent。尚未 push 或创建 PR。") }
          : {
              kind: "unconfirmed",
              text: t("任务已发出但未收到回执。请检查当前房间，不要重复派发。"),
            },
      );
    } catch (error) {
      setResult({
        kind: "error",
        text: error instanceof Error ? error.message : t("任务发送失败。"),
      });
    } finally {
      setBusy(false);
      lock.current = false;
    }
  }

  const feedback =
    review?.task && problem && !busy && !sent ? { kind: "error", text: problem } : result;
  const showLink = link?.needsClipboard && (result?.kind === "copied" || result?.kind === "error");
  const footer = !review ? (
    <>
      <Button variant="ghost" onClick={() => setContributing(!contributing)}>
        <Icon name={contributing ? "arrow-left" : "terminal"} size={16} />
        {contributing ? t("返回反馈") : t("让我的 Agent 来修")}
      </Button>
      <Tooltip content={reason || undefined}>
        <Button variant="primary" disabled={Boolean(reason)} onClick={preview}>
          {contributing ? t("预览任务") : t("预览最终正文")}
          <Icon name="arrow-right" size={15} />
        </Button>
      </Tooltip>
    </>
  ) : sent ? (
    <Button variant="primary" onClick={onClose}>
      {t("完成")}
    </Button>
  ) : (
    <>
      <Button variant="ghost" aria-disabled={busy} onClick={back}>
        <Icon name="arrow-left" size={15} />
        {t("返回编辑")}
      </Button>
      {review.task ? (
        <Tooltip content={problem || undefined}>
          <Button
            variant="primary"
            aria-disabled={busy || Boolean(problem)}
            onClick={() => void contribute()}
          >
            <Icon name="send" size={15} />
            {busy ? t("正在发送…") : t("确认交给 Agent")}
          </Button>
        </Tooltip>
      ) : (
        <>
          <Tooltip content={t("复制正文")}>
            <Button
              variant={link?.needsClipboard && !showLink ? "primary" : "secondary"}
              aria-label={t("复制正文")}
              aria-disabled={busy}
              className={link?.needsClipboard && !showLink ? undefined : "feedback-copy"}
              onClick={() => void copy()}
            >
              <Icon name="copy" size={15} />
              <span
                className={link?.needsClipboard && !showLink ? undefined : "feedback-copy-label"}
              >
                {t("复制正文")}
              </span>
            </Button>
          </Tooltip>
          {showLink ? (
            <a
              className={buttonClass({ variant: "primary" })}
              href={link.url}
              target="_blank"
              rel="noreferrer"
            >
              <Icon name="external" size={15} />
              {t("打开 GitHub")}
            </a>
          ) : (
            !link?.needsClipboard && (
              <Button variant="primary" aria-disabled={busy} onClick={openGitHub}>
                <Icon name="github" size={16} />
                {t("去 GitHub 确认提交")}
              </Button>
            )
          )}
        </>
      )}
    </>
  );

  return (
    <AppDialog
      size="md"
      className="feedback-dialog"
      title={
        sent
          ? t("任务发送结果")
          : review
            ? review.task
              ? t("确认 Agent 任务")
              : t("最终正文预览")
            : t("反馈与共建")
      }
      dialogRef={dialog}
      bodyRef={body}
      initialFocus={
        contributing || window.matchMedia?.("(pointer: coarse)").matches ? dialog : titleRef
      }
      tabThroughButtons
      onClose={() => void close()}
      tools={<DocsLink to="contributing">{t("指南")}</DocsLink>}
      toolbar={
        !review && (
          <div className="feedback-toolbar">
            <Segmented
              variant="compact"
              aria-label={t("反馈类型")}
              value={fields.type}
              options={[
                { value: "bug", label: t("报告问题") },
                { value: "feature", label: t("建议功能") },
              ]}
              onChange={(type: FeedbackType) => setFields({ ...fields, type })}
            />
            <Tooltip content={t("查找已有 issue")}>
              <a
                aria-label={t("查找已有 issue")}
                href={`${SUPERHIVE_REPOSITORY}/issues`}
                target="_blank"
                rel="noreferrer"
                className="feedback-search"
              >
                <Icon name="search" size={14} />
                <span>{t("查找已有 issue")}</span>
              </a>
            </Tooltip>
          </div>
        )
      }
      footer={
        <div className="feedback-footer">
          {feedback && (
            <div
              role={feedback.kind === "error" ? "alert" : "status"}
              className={`feedback-result ${feedback.kind}`}
            >
              <Icon
                name={
                  feedback.kind === "error" || feedback.kind === "unconfirmed" ? "alert" : "info"
                }
                size={15}
              />
              <span>
                {feedback.text}
                {link &&
                  !link.needsClipboard &&
                  (feedback.kind === "opened" || feedback.kind === "error") && (
                    <a href={link.url} target="_blank" rel="noreferrer">
                      {t("备用链接")}
                    </a>
                  )}
              </span>
            </div>
          )}
          <div className="feedback-actions" key={page} onClickCapture={guardDoubleClick}>
            {footer}
          </div>
        </div>
      }
    >
      {review ? (
        <section
          className="feedback-preview"
          aria-label={review.task ? t("查看将交给 Agent 的任务") : t("最终正文预览")}
        >
          <h3>{review.task ? t("交给 {0}", { 0: review.task.agent }) : review.report.title}</h3>
          {!sent && (
            <p className="feedback-hint">
              <Icon name={review.task ? "users" : "shield"} size={16} />
              {review.task
                ? t("房间成员能看到以下任务和目录。确认后发送。")
                : link?.needsClipboard
                  ? t("正文太长，需复制到 GitHub 的「描述」中。提交后内容将公开。")
                  : t("请检查隐私信息。只有在 GitHub 确认后，反馈才会公开。")}
            </p>
          )}
          {!sent && review.partial && (
            <p className="feedback-warning">{t("未附上尚未读到的诊断项。返回编辑可重新检查。")}</p>
          )}
          <TextArea
            ref={previewText}
            value={review.task?.body ?? review.report.body}
            aria-label={review.task ? t("任务正文") : t("反馈正文")}
            rows={15}
            readOnly
            resize="none"
            monospace
          />
        </section>
      ) : (
        <>
          {contributing && (
            <ContributionFields
              assignment={assignment}
              options={options}
              problem={problem}
              update={(patch) => setAssignment({ ...assignment, ...patch })}
            />
          )}
          <div className="feedback-editor">
            <ReportFields
              fields={fields}
              titleRef={titleRef}
              update={(patch) => setFields({ ...fields, ...patch })}
            />
            <DiagnosticList
              sections={sections}
              checked={checked}
              fromTarget={Boolean(props.target)}
              onChange={(next) => setSelection({ ...selection, [fields.type]: next })}
            />
          </div>
        </>
      )}
    </AppDialog>
  );
}
