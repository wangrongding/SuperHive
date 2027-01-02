import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { PluginRecord, PluginWrite } from "@superhive/protocol";
import { Icon } from "./app-icons";
import { Button, IconButton } from "./button";
import { confirmAction } from "./confirm-dialog";
import { ControlRow } from "./control-row";
import { t } from "./i18n";
import { returnFocus } from "./focus-return";
import { Input, TextArea } from "./input";
import { Select, type SelectOption } from "./select";
import { Tooltip } from "./tooltip";

export type IssueWrite = Omit<PluginWrite, "clientMessageId">;
export type Draft = { base?: PluginRecord; title?: string };

export function labelIds(issue?: PluginRecord): string[] {
  return Array.isArray(issue?.data.labels) ? issue.data.labels : [];
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="issue-field" role="group" aria-label={label}>
      <span>{label}</span>
      {children}
    </div>
  );
}

export function useIssueBack(active: boolean, dirty: boolean, onClose: () => void) {
  const confirming = useRef(false);
  async function back(event?: MouseEvent) {
    if (!active || confirming.current || document.querySelector('[role="alertdialog"]')) return;
    if (dirty) {
      confirming.current = true;
      const discard = await confirmAction({
        title: t("放弃没保存的修改？"),
        message: t("关闭后，填写的内容将丢失。"),
        cancelLabel: t("继续编辑"),
        confirmLabel: t("放弃修改"),
        danger: true,
        ...(event ? { openingClick: event } : {}),
      });
      confirming.current = false;
      if (!discard) return;
    }
    onClose();
  }
  useEffect(() => {
    if (!active) return;
    function escape(event: KeyboardEvent) {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        event.repeat ||
        event.isComposing ||
        event.keyCode === 229 ||
        document.querySelector(".select-panel")
      )
        return;
      event.preventDefault();
      void back();
    }
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  });
  return back;
}

// The shared plugin write schema allows at most 24 distinct references per field.
const labelLimit = 24;
export function IssueEditor({
  draft,
  members,
  labels,
  create,
  pending,
  stale,
  onClose,
  run,
}: {
  draft: Draft;
  members: SelectOption[];
  labels: SelectOption[];
  create: boolean;
  pending: string | undefined;
  stale: boolean;
  onClose: () => void;
  run: (request: IssueWrite, click?: MouseEvent) => Promise<PluginRecord | undefined>;
}) {
  const { base } = draft;
  const originalTitle = String(base?.data.title ?? "");
  const originalDescription = String(base?.data.description ?? "");
  const originalAssignee = String(base?.data.assignee ?? "");
  const originalIds = labelIds(base);
  const [title, setTitle] = useState(draft.title ?? originalTitle);
  const [description, setDescription] = useState(originalDescription);
  const [assignee, setAssignee] = useState(originalAssignee);
  const [ids, setIds] = useState(originalIds);
  const [newLabel, setNewLabel] = useState("");
  const [invalid, setInvalid] = useState<"title" | "label" | "pendingLabel">();
  const titleRef = useRef<HTMLInputElement>(null);
  const labelRef = useRef<HTMLInputElement>(null);
  const tagsRef = useRef<HTMLDivElement>(null);
  const busy = !!pending;
  const dirty =
    title !== originalTitle ||
    description !== originalDescription ||
    assignee !== originalAssignee ||
    !!newLabel ||
    ids.length !== originalIds.length ||
    ids.some((id) => !originalIds.includes(id));
  const back = useIssueBack(!busy, dirty, onClose);
  const available = labels.filter((item) => !ids.includes(item.value));
  const former = assignee && !members.some((member) => member.value === assignee);
  useEffect(() => {
    titleRef.current?.focus();
  }, []);

  // At the last available slot the picker disappears. Removing a tag can also
  // remove the focused button. Keep keyboard users in the label field.
  const previousIds = useRef(ids);
  useLayoutEffect(() => {
    if (previousIds.current === ids) return;
    previousIds.current = ids;
    if (document.activeElement === document.body) {
      returnFocus(
        labelRef.current ??
          tagsRef.current?.querySelector('button[role="combobox"]') ??
          tagsRef.current?.querySelector(".issue-selected-tag:last-child button") ??
          titleRef.current,
      );
    }
  }, [ids]);

  async function addLabel() {
    if (busy || ids.length >= labelLimit) return;
    const name = newLabel.trim();
    if (!name) {
      setInvalid("label");
      labelRef.current?.focus();
      return;
    }
    setInvalid(undefined);
    const existing = labels.find((label) => label.label === name);
    const id =
      existing?.value ?? (await run({ resource: "labels", action: "create", input: { name } }))?.id;
    if (id) {
      setNewLabel("");
      setIds((prev) => (prev.includes(id) ? prev : [...prev, id]));
    }
    labelRef.current?.focus();
  }

  function save(click: MouseEvent) {
    if (busy || stale) return;
    if (!title.trim()) {
      setInvalid("title");
      titleRef.current?.focus();
      return;
    }
    if (newLabel.trim()) {
      setInvalid("pendingLabel");
      labelRef.current?.focus();
      return;
    }
    void run(
      {
        resource: "issues",
        action: base ? "edit" : "report",
        input: {
          title: title.trim(),
          description,
          labels: ids,
          // An unchanged former assignee is valid on the record, but cannot be reassigned.
          ...(!former || assignee !== originalAssignee ? { assignee: assignee || null } : {}),
        },
        ...(base ? { id: base.id, expectedVersion: base.version } : {}),
      },
      click,
    );
  }

  return (
    <>
      <header>
        <h2>{base ? t("编辑问题") : t("登记问题")}</h2>
        <Button size="sm" variant="ghost" disabled={busy} onClick={(e) => void back(e.nativeEvent)}>
          {t("取消")}
        </Button>
      </header>
      <div className="issue-scroll issue-form">
        <Field label={t("问题标题")}>
          <Input
            ref={titleRef}
            invalid={invalid === "title"}
            aria-label={t("问题标题")}
            aria-required="true"
            placeholder={t("简述遇到的问题")}
            maxLength={160}
            value={title}
            readOnly={busy}
            onChange={(e) => {
              if (invalid === "title") setInvalid(undefined);
              setTitle(e.target.value);
            }}
          />
          {invalid === "title" && <small role="alert">{t("请填写问题标题。")}</small>}
        </Field>
        <Field label={t("复现步骤")}>
          <TextArea
            rows={4}
            aria-label={t("复现步骤")}
            placeholder={t("做了什么？预期和实际结果有什么不同？")}
            maxLength={2000}
            readOnly={busy}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </Field>
        <Field label={t("负责人")}>
          <Select
            aria-label={t("负责人")}
            value={assignee}
            disabled={busy}
            options={[
              { value: "", label: t("未指派") },
              ...(former
                ? [
                    {
                      value: assignee,
                      label: t("已离开"),
                      disabled: true,
                      disabledReason: t("已离开"),
                    },
                  ]
                : []),
              ...members,
            ]}
            onChange={setAssignee}
          />
          <small>{t("指派不会唤醒 Agent。")}</small>
        </Field>
        <div ref={tagsRef}>
          <Field label={t("标签")}>
            {!!ids.length && (
              <div className="issue-tags" aria-live="polite">
                {ids.map((id) => {
                  const name = labels.find((item) => item.value === id)?.label ?? t("加载中…");
                  return (
                    <span key={id} className="issue-selected-tag">
                      <span>{name}</span>
                      <IconButton
                        size="sm"
                        label={t("移除 {0}", { 0: name })}
                        disabled={busy}
                        onClick={() => setIds(ids.filter((value) => value !== id))}
                      >
                        <Icon name="close" size={13} />
                      </IconButton>
                    </span>
                  );
                })}
              </div>
            )}
            {ids.length >= labelLimit ? (
              <small>{t("每条问题最多添加 {0} 个标签。", { 0: labelLimit })}</small>
            ) : (
              <>
                {!!available.length && (
                  <Select
                    aria-label={t("添加标签")}
                    value=""
                    disabled={busy}
                    options={[{ value: "", label: t("添加标签") }, ...available]}
                    onChange={(id) => {
                      if (!id) return;
                      if (ids.length === labelLimit - 1 && newLabel.trim()) {
                        setInvalid("pendingLabel");
                        labelRef.current?.focus();
                        return;
                      }
                      setIds([...ids, id]);
                    }}
                  />
                )}
                {create && (
                  <ControlRow>
                    <Input
                      ref={labelRef}
                      invalid={invalid === "label" || invalid === "pendingLabel"}
                      maxLength={24}
                      aria-label={t("新标签")}
                      placeholder={t("新标签")}
                      value={newLabel}
                      readOnly={busy}
                      onChange={(e) => {
                        if (invalid !== "title") setInvalid(undefined);
                        setNewLabel(e.target.value);
                      }}
                      onKeyDown={(event) => {
                        if (
                          event.key !== "Enter" ||
                          event.nativeEvent.isComposing ||
                          event.keyCode === 229
                        )
                          return;
                        event.preventDefault();
                        if (!event.repeat) void addLabel();
                      }}
                    />
                    <Tooltip content={t("按回车添加，房间成员也可复用。")}>
                      <Button
                        disabled={busy}
                        loading={pending === "create"}
                        onClick={() => void addLabel()}
                      >
                        {t("添加")}
                      </Button>
                    </Tooltip>
                  </ControlRow>
                )}
                {invalid === "label" && <small role="alert">{t("请输入标签名称。")}</small>}
                {invalid === "pendingLabel" && (
                  <small role="alert">{t("请先添加或清空新标签。")}</small>
                )}
              </>
            )}
          </Field>
        </div>
      </div>
      <footer className="issue-line">
        {stale ? (
          <div role="alert">{t("其他成员已修改，请取消后核对最新版本。")}</div>
        ) : (
          <>
            <small>{t("仅标题必填")}</small>
            <Button
              variant="primary"
              loading={pending === "report" || pending === "edit"}
              disabled={busy}
              onClick={(event) => save(event.nativeEvent)}
            >
              {base ? t("保存") : t("登记问题")}
            </Button>
          </>
        )}
      </footer>
    </>
  );
}
