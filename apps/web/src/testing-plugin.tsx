/** Official testing panel. This module runs only in its own sandbox. */
import { useEffect, useRef, useState } from "react";
import {
  createPluginClient,
  PluginClientError,
  type PluginContext,
  type PluginMember,
  type PluginRecord,
  type PluginPage,
} from "@superhive/protocol";
import { Button } from "./button";
import { Pressable } from "./pressable";
import { Select } from "./select";
import { TextArea } from "./input";
import { Icon } from "./app-icons";
import { Tooltip } from "./tooltip";
import {
  Field,
  IssueEditor,
  labelIds,
  useIssueBack,
  type Draft,
  type IssueWrite,
} from "./testing-issue-editor";
import { confirmAction } from "./confirm-dialog";
import { createClientMessageId } from "./client-id";
import { returnFocus, useReturnFocusOnClose } from "./focus-return";
import { setLocalePreference, t } from "./i18n";
import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/controls.css";
import "./styles/button.css";
import "./styles/tooltip.css";
import "./styles/confirm-dialog.css";
import "./styles/testing-plugin.css";

const hive = createPluginClient();
const resource = "issues";
const statusNames = () => ({
  open: t("待修复"),
  review: t("待回归"),
  returned: t("已退回"),
  closed: t("已关闭"),
});
const actions = () => ({
  report: t("登记问题"),
  edit: t("编辑"),
  fix: t("提交回归"),
  return: t("退回"),
  pass: t("通过并关闭"),
  reopen: t("重新打开"),
  delete: t("删除问题"),
});
const named = (table: Record<string, string>, key: string) => table[key] ?? key;
const options = (table: Record<string, string>) =>
  Object.entries(table).map(([value, label]) => ({ value, label }));
const idOf = (item: PluginRecord) => item.id.slice(0, 6).toUpperCase();
function message(error: unknown) {
  if (error instanceof PluginClientError) {
    switch (error.code) {
      case "CONFLICT":
        return t("别人已改过这条问题。请核对最新记录，再重新编辑。");
      case "BAD_PARAMS":
        return t("请检查必填项、负责人和标签。");
      case "PERMISSION_DENIED":
        return t("没有操作权限，请联系房主。");
      case "LIMIT_EXCEEDED":
        return t("已达到插件容量限制。");
      case "NOT_FOUND":
        return t("问题已删除。");
    }
  }
  return t("连接中断，请重试。");
}

function Status({ issue }: { issue: PluginRecord }) {
  const state = String(issue.data.status);
  return <span className={"issue-status " + state}>{named(statusNames(), state)}</span>;
}
function IssueMeta({
  owner,
  tags,
  compact = false,
}: {
  owner: string;
  tags: string[];
  compact?: boolean;
}) {
  const visible = compact ? tags.slice(0, 2) : tags;
  const extra = tags.length - visible.length;
  return (
    <span className="issue-meta">
      <span className="issue-assignee">
        <Icon name="user" size={14} />
        {owner}
      </span>
      {!!tags.length && (
        <span className="issue-tags">
          {visible.map((tag, index) => (
            <Tooltip key={index} content={tag} overflowOnly>
              <span className="issue-tag">{tag}</span>
            </Tooltip>
          ))}
          {extra > 0 && (
            <Tooltip content={t("打开问题查看全部 {0} 个标签", { 0: tags.length })}>
              <small aria-label={t("还有 {0} 个标签", { 0: extra })}>+{extra}</small>
            </Tooltip>
          )}
        </span>
      )}
    </span>
  );
}

function choices(members: PluginMember[]) {
  const states = { busy: t("忙碌"), offline: t("离线"), online: t("在线") };
  return members.map((m) => ({
    value: m.id,
    label: m.name,
    description: (m.type === "agent" ? "Agent · " : "") + states[m.status],
  }));
}
const firstPage: PluginPage = { records: [], nextCursor: null };
function usePages(
  load: (cursor?: number) => Promise<PluginPage>,
  key: string,
  epoch: number,
  onError: (error: unknown) => void,
) {
  const [result, setResult] = useState({ key, page: firstPage });
  const page = result.key === key ? result.page : firstPage;
  const [size, setSize] = useState({ key, count: 1 });
  const count = size.key === key ? size.count : 1;
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let stopped = false;
    setLoading(true);
    async function read() {
      const records = new Map<string, PluginRecord>();
      let nextCursor: number | null = null;
      for (let i = 0; i < count; i++) {
        const next: PluginPage = await load(nextCursor ?? undefined);
        if (stopped) return;
        for (const item of next.records) records.set(item.id + "/" + item.version, item);
        nextCursor = next.nextCursor;
        if (!nextCursor) break;
      }
      setResult({ key, page: { records: [...records.values()], nextCursor } });
    }
    void read()
      .catch((error) => {
        if (stopped) return;
        if (result.key !== key) setResult({ key, page: firstPage });
        onError(error);
      })
      .finally(() => {
        if (!stopped) setLoading(false);
      });
    return () => {
      stopped = true;
    };
  }, [key, epoch, count]);
  return {
    ...page,
    // The next filter starts loading before the effect runs. Don't briefly
    // unmount the focused filter bar by displaying an empty room.
    loading: loading || result.key !== key,
    more: page.nextCursor ? (
      <Button
        size="sm"
        variant="ghost"
        loading={loading}
        onClick={() => setSize({ key, count: count + 1 })}
      >
        {t("加载更多")}
      </Button>
    ) : null,
  };
}

function History({
  id,
  epoch,
  onError,
}: {
  id: string;
  epoch: number;
  onError: (error: unknown) => void;
}) {
  const page = usePages(
    (cursor) => hive.records.history({ resource, id, cursor }),
    id,
    epoch,
    onError,
  );
  return (
    <section className="issue-timeline" aria-label={t("处理记录")}>
      <h3>{t("处理记录")}</h3>
      <ol className="issue-history" aria-busy={page.loading}>
        {page.records.map((r) => (
          <li key={r.version}>
            <div className="issue-line">
              <strong>{named(actions(), r.action)}</strong>
              <small>v{r.version}</small>
            </div>
            <small className="issue-byline">
              <span>{r.actor.name}</span>
              <time dateTime={r.updatedAt}>
                {new Date(r.updatedAt).toLocaleString(document.documentElement.lang, {
                  month: "short",
                  day: "numeric",
                  hour: "2-digit",
                  minute: "2-digit",
                })}
              </time>
            </small>
            {r.note && <p>{r.note}</p>}
          </li>
        ))}
      </ol>
      {page.more}
    </section>
  );
}

export function TestingPanel() {
  const [context, setContext] = useState<PluginContext>();
  const [epoch, refresh] = useState(0);
  const [members, setMembers] = useState<PluginMember[]>([]);
  const [labels, setLabels] = useState<PluginRecord[]>([]);
  const [selected, select] = useState<PluginRecord>();
  const [draft, setDraft] = useState<Draft>();
  const [note, setNote] = useState("");
  const [filter, setFilter] = useState<Record<string, string>>({});
  const [pending, setPending] = useState<string>();
  const busy = !!pending;
  const openingClick = useRef<MouseEvent | undefined>(undefined);
  const confirmingDelete = useRef(false);
  const [error, setError] = useState("");
  const [invalidNote, setInvalidNote] = useState(false);
  const [stale, setStale] = useState(false);
  const [submitted, setSubmitted] = useState<PluginRecord>();
  const attempted = useRef<{ key: string; id: string } | undefined>(undefined);
  const noteRef = useRef<HTMLTextAreaElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const filtersRef = useRef<HTMLDivElement>(null);
  const origin = useRef<HTMLElement | null>(null);
  const reportRef = useRef<HTMLButtonElement>(null);
  const editRef = useRef<HTMLButtonElement>(null);
  const openedFrom = useReturnFocusOnClose(!!draft, (key) =>
    key === "edit" ? editRef.current : (reportRef.current ?? backRef.current),
  );
  const rights = context?.operations ?? [];
  const create = rights.includes("create");
  const edit = rights.includes("update");
  const retry = () => {
    setError("");
    refresh((n) => n + 1);
  };
  const report = (reason: unknown) => setError(message(reason));
  useEffect(() => {
    function apply(next: PluginContext) {
      document.documentElement.dataset.theme = next.theme;
      setLocalePreference(next.locale === "en" ? "en" : "zh-CN");
      setContext(next);
    }
    const stop = hive.events.on("context", apply);
    void hive.context.get().then(apply, report);
    let disposed = false;
    let timer: number | undefined;
    let off: (() => void) | undefined;
    void hive.events
      .subscribe((change) => {
        if (change.type === "resync") retry();
        else
          timer ??= window.setTimeout(() => {
            timer = undefined;
            refresh((n) => n + 1);
          }, 100);
      })
      .then((unsubscribe) => {
        if (disposed) unsubscribe();
        else off = unsubscribe;
      }, report);
    return () => {
      stop();
      disposed = true;
      window.clearTimeout(timer);
      off?.();
    };
  }, []);
  useEffect(() => {
    const open = (args: string) => {
      if (!create) {
        setError(t("没有操作权限，请联系房主。"));
        return;
      }
      if (busy || draft || note || document.querySelector('[role="alertdialog"]')) {
        setError(t("请先完成当前编辑，再登记新问题。"));
        return;
      }
      startReport(args);
    };
    if (context && pendingCommand !== undefined) {
      open(pendingCommand);
      pendingCommand = undefined;
    }
    commandHandler = context ? open : undefined;
    return () => {
      commandHandler = undefined;
    };
  }, [context, create, draft, busy, note]);
  useEffect(() => {
    if (selected && !draft) returnFocus(backRef.current);
  }, [selected?.id]);
  useEffect(() => {
    let stopped = false;
    void hive.room.members().then(
      (people) => {
        if (!stopped) setMembers(people);
      },
      (e) => {
        if (!stopped) report(e);
      },
    );
    return () => {
      stopped = true;
    };
  }, [context, epoch]);
  useEffect(() => {
    let stopped = false;
    async function fetchOptions() {
      let cursor: number | null = null;
      const tags = new Map<string, PluginRecord>();
      do {
        const next: PluginPage = await hive.records.list({
          resource: "labels",
          cursor: cursor ?? undefined,
          limit: 50,
        });
        if (stopped) return;
        for (const tag of next.records) tags.set(tag.id, tag);
        cursor = next.nextCursor;
      } while (cursor);
      setLabels([...tags.values()]);
    }
    void fetchOptions().catch((e) => {
      if (!stopped) report(e);
    });
    return () => {
      stopped = true;
    };
  }, [epoch]);
  const query = Object.fromEntries(Object.entries(filter).filter(([, v]) => v));
  const issues = usePages(
    (cursor) => hive.records.list({ resource, filter: query, cursor }),
    JSON.stringify(query),
    epoch,
    report,
  );
  const memberOptions = choices(members);
  const labelOptions = labels.map((label) => ({ value: label.id, label: String(label.data.name) }));
  const memberName = (r: PluginRecord) =>
    r.data.assignee
      ? (members.find((m) => m.id === r.data.assignee)?.name ?? t("已离开"))
      : t("未指派");
  const labelNames = new Map(labelOptions.map((item) => [item.value, item.label]));
  const tags = (issue: PluginRecord) =>
    labelIds(issue).map((id) => labelNames.get(id) ?? t("加载中…"));
  const activeId = selected?.id;
  useEffect(() => {
    if (!activeId) return;
    let stopped = false;
    void hive.records.get({ resource, id: activeId }).then(
      ({ record }) => {
        if (stopped) return;
        if (draft?.base && draft.base.version < record.version) setStale(true);
        setSubmitted((prev) => (prev?.id === record.id ? prev : undefined));
        select((prev) =>
          prev && prev.id === record.id && record.version > prev.version ? record : prev,
        );
      },
      (reason) => {
        if (stopped) return;
        if (reason instanceof PluginClientError && reason.code === "NOT_FOUND") setStale(true);
        report(reason);
      },
    );
    return () => {
      stopped = true;
    };
  }, [activeId, epoch, !!draft]);
  function closeEditor() {
    setDraft(undefined);
    setStale(false);
    setInvalidNote(false);
    setError("");
  }
  function clearNote() {
    setNote("");
    setSubmitted(undefined);
    setInvalidNote(false);
  }
  function startReport(title = "") {
    origin.current = null;
    openedFrom("report");
    select(undefined);
    setError("");
    setStale(false);
    setDraft({ title: title.slice(0, 160) });
  }
  function showList() {
    select(undefined);
    clearNote();
    setError("");
    setStale(false);
    requestAnimationFrame(() =>
      returnFocus(
        origin.current?.isConnected
          ? origin.current
          : (reportRef.current ?? filtersRef.current?.querySelector("button")),
      ),
    );
  }
  const back = useIssueBack(!!selected && !draft && !busy, !!note, showList);

  async function run(request: IssueWrite, click?: MouseEvent) {
    if (busy) return;
    if (click) openingClick.current = click;
    const key = JSON.stringify(request);
    const id = attempted.current?.key === key ? attempted.current.id : createClientMessageId();
    attempted.current = { key, id };
    setInvalidNote(false);
    setPending(request.action);
    setError("");
    try {
      const { record } = await hive.actions.run({ ...request, clientMessageId: id });
      attempted.current = undefined;
      if (request.resource === "labels") {
        setLabels((prev) =>
          prev.some((item) => item.id === record.id) ? prev : [record, ...prev],
        );
      } else if (record.operation === "delete") {
        origin.current = null;
        showList();
      } else {
        closeEditor();
        if (request.action === "edit") {
          // Editing metadata never submits a pending transition note.
          if (submitted?.version === request.expectedVersion && note) setSubmitted(record);
        } else {
          clearNote();
        }
        select(record);
      }
      refresh((n) => n + 1);
      return record;
    } catch (reason) {
      report(reason);
      if (
        reason instanceof PluginClientError &&
        (reason.code === "CONFLICT" || reason.code === "NOT_FOUND")
      ) {
        if (request.resource === resource && (draft?.base || reason.code === "NOT_FOUND"))
          setStale(true);
        refresh((n) => n + 1);
      }
    } finally {
      setPending(undefined);
    }
  }
  async function transition(
    action: "fix" | "return" | "pass" | "reopen" | "delete",
    event: MouseEvent,
  ) {
    if (!selected || stale || busy || confirmingDelete.current) return;
    // A newly displayed action may be under the pointer. Check before opening
    // a dialog, never replay the opening click after the user confirms.
    const previous = openingClick.current;
    if (
      previous &&
      event.detail > 0 &&
      event.timeStamp - previous.timeStamp < 400 &&
      Math.hypot(event.clientX - previous.clientX, event.clientY - previous.clientY) < 12
    )
      return;
    const target = { resource, action, id: selected.id, expectedVersion: selected.version };
    if (action === "delete") {
      if (document.querySelector('[role="alertdialog"]')) return;
      confirmingDelete.current = true;
      try {
        const confirmed = await confirmAction({
          title: t("删除问题？"),
          message: note
            ? t("问题和未提交的说明将被移除，已保存的记录仍会保留。")
            : t("从房间列表移除，保留处理记录。"),
          confirmLabel: t("删除"),
          danger: true,
          openingClick: event,
          fallbackFocus: backRef.current,
        });
        if (confirmed) await run(target);
      } finally {
        confirmingDelete.current = false;
      }
      return;
    }
    if (["return", "fix", "reopen"].includes(action) && !note.trim()) {
      setInvalidNote(true);
      noteRef.current?.focus();
      return;
    }
    await run({ ...target, ...(note.trim() ? { note: note.trim() } : {}) }, event);
  }
  const state = selected?.data.status;
  const noteConflict = !!submitted && submitted.version !== selected?.version;
  const active = !!(selected || draft);
  const filtered = !!Object.keys(query).length;
  const empty = !active && !issues.records.length && !issues.loading && !error;
  const filterBy = (key: string, label: string, values: { value: string; label: string }[]) => (
    <Select
      appearance="chip"
      aria-label={label}
      value={filter[key] ?? ""}
      onChange={(value) => setFilter({ ...filter, [key]: value })}
      options={[
        { value: "", label },
        ...(key === "assignee" && filter[key] && !values.some((v) => v.value === filter[key])
          ? [
              {
                value: filter[key],
                label: t("已离开"),
                disabled: true,
                disabledReason: t("已离开"),
              },
            ]
          : []),
        ...values,
      ]}
    />
  );
  function clearFilters() {
    setFilter({});
    returnFocus(filtersRef.current?.querySelector("button"));
  }
  const reportButton = (
    <Button ref={reportRef} size="sm" variant="primary" onClick={() => startReport()}>
      <Icon name="plus" size={14} />
      {t("登记问题")}
    </Button>
  );
  return (
    <>
      {error && (
        <div className="issue-error" role="alert">
          {error}
          <Button size="sm" variant="link" onClick={retry}>
            {t("刷新")}
          </Button>
        </div>
      )}
      {!active && (
        <>
          <header>
            <h2>{t("测试问题")}</h2>
            {create
              ? !(empty && !filtered) && reportButton
              : !edit && !rights.includes("delete") && <small>{t("只读")}</small>}
          </header>
          {(!empty || filtered) && (
            <div className="issue-filters" ref={filtersRef}>
              {filterBy("status", t("状态"), options(statusNames()))}
              {filterBy("assignee", t("负责人"), memberOptions)}
              {filterBy("labels", t("标签"), labelOptions)}
              {filtered && !empty && (
                <Button size="sm" variant="link" onClick={clearFilters}>
                  {t("清除筛选")}
                </Button>
              )}
            </div>
          )}
        </>
      )}
      <div className="issue-scroll" hidden={active} aria-busy={issues.loading}>
        {issues.records.map((issue) => (
          <Pressable
            className="issue-item"
            key={issue.id}
            onClick={(event) => {
              openingClick.current = event.nativeEvent;
              origin.current = event.currentTarget;
              setError("");
              select(issue);
            }}
          >
            <span className="issue-line">
              <Status issue={issue} />
              <small>#{idOf(issue)}</small>
            </span>
            <Tooltip content={String(issue.data.title)} overflowOnly>
              <strong>{String(issue.data.title)}</strong>
            </Tooltip>
            <IssueMeta owner={memberName(issue)} tags={tags(issue)} compact />
          </Pressable>
        ))}
        {issues.more}
        {empty && (
          <div className="issue-empty">
            <Icon name={filtered ? "search" : "board"} size={32} />
            <h3>{filtered ? t("没有符合条件的问题。") : t("还没有问题。")}</h3>
            {filtered ? (
              <Button onClick={clearFilters}>{t("清除筛选")}</Button>
            ) : create ? (
              <>
                <p>{t("记录复现步骤，跟进修复和回归。")}</p>
                {reportButton}
              </>
            ) : (
              <p>{t("房间成员登记后，问题会显示在这里。")}</p>
            )}
          </div>
        )}
      </div>
      {draft ? (
        <IssueEditor
          draft={draft}
          members={memberOptions}
          labels={labelOptions}
          create={create}
          pending={pending}
          stale={stale}
          onClose={closeEditor}
          run={run}
        />
      ) : (
        selected && (
          <>
            <header>
              <Button
                ref={backRef}
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={(e) => void back(e.nativeEvent)}
              >
                <Icon name="arrow-left" size={15} />
                {t("返回列表")}
              </Button>
              <small>
                #{idOf(selected)} · v{selected.version}
              </small>
            </header>
            <article className="issue-scroll" key={selected.id}>
              <div className="issue-line">
                <Status issue={selected} />
                {edit && !stale && (
                  <Button
                    ref={editRef}
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    onClick={() => {
                      openedFrom("edit");
                      setError("");
                      setDraft({ base: selected });
                    }}
                  >
                    <Icon name="edit" size={14} />
                    {t("编辑")}
                  </Button>
                )}
              </div>
              <h2>{String(selected.data.title)}</h2>
              <IssueMeta owner={memberName(selected)} tags={tags(selected)} />
              {!!selected.data.description && (
                <section className="issue-description">
                  <h3>{t("复现步骤")}</h3>
                  <p>{String(selected.data.description)}</p>
                </section>
              )}
              {edit && (
                <section className="issue-controls">
                  <Field label={t("处理说明")}>
                    <TextArea
                      ref={noteRef}
                      invalid={invalidNote}
                      rows={3}
                      aria-label={t("处理说明")}
                      maxLength={2000}
                      readOnly={busy || stale}
                      placeholder={
                        state === "review"
                          ? t("退回时请填写原因")
                          : state === "closed"
                            ? t("填写重新打开的原因")
                            : t("填写修复说明")
                      }
                      value={note}
                      onChange={(e) => {
                        setInvalidNote(false);
                        setNote(e.target.value);
                        setSubmitted(e.target.value ? (submitted ?? selected) : undefined);
                      }}
                    />
                    {invalidNote && <small role="alert">{t("请填写处理说明。")}</small>}
                  </Field>
                  {noteConflict ? (
                    <div role="alert">{t("版本已更新。核对记录后请重新填写说明。")}</div>
                  ) : (
                    !stale && (
                      <div className="issue-buttons" key={selected.version}>
                        {(state === "open" || state === "returned") && (
                          <Button
                            variant="primary"
                            loading={pending === "fix"}
                            disabled={busy}
                            onClick={(e) => transition("fix", e.nativeEvent)}
                          >
                            {t("提交回归")}
                          </Button>
                        )}
                        {state === "review" && (
                          <>
                            <Button
                              tone="danger"
                              loading={pending === "return"}
                              disabled={busy}
                              onClick={(e) => transition("return", e.nativeEvent)}
                            >
                              {t("退回")}
                            </Button>
                            <Button
                              variant="primary"
                              loading={pending === "pass"}
                              disabled={busy}
                              onClick={(e) => transition("pass", e.nativeEvent)}
                            >
                              <Icon name="check" size={15} />
                              {t("通过并关闭")}
                            </Button>
                          </>
                        )}
                        {state === "closed" && (
                          <Button
                            loading={pending === "reopen"}
                            disabled={busy}
                            onClick={(e) => transition("reopen", e.nativeEvent)}
                          >
                            {t("重新打开")}
                          </Button>
                        )}
                      </div>
                    )
                  )}
                </section>
              )}
              <History id={selected.id} epoch={epoch} onError={report} />
              {rights.includes("delete") && !stale && (
                <Button
                  tone="danger"
                  variant="ghost"
                  disabled={busy}
                  loading={pending === "delete"}
                  onClick={(e) => transition("delete", e.nativeEvent)}
                >
                  <Icon name="trash" size={15} />
                  {t("删除问题")}
                </Button>
              )}
            </article>
          </>
        )
      )}
    </>
  );
}

// A command can arrive before React mounts or the initial context is available.
let commandHandler: ((args: string) => void) | undefined;
let pendingCommand: string | undefined;
hive.events.on("command", ({ args }) => {
  if (commandHandler) commandHandler(args);
  else pendingCommand = args;
});
