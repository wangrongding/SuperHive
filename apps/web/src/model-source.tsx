import { useState, useEffect, useRef, useId } from "react";
import {
  modelProtocols,
  type ModelProfile,
  type ModelSource,
  type ModelSourceTool,
} from "@superhive/protocol";
import { Button } from "./button";
import { Checkbox } from "./checkbox";
import { Input } from "./input";
import { Disclosure } from "./disclosure";
import { Select } from "./select";
import { Segmented } from "./segmented";
import { t } from "./i18n";
import type { LocalAgentsState } from "./local-agents";
const blank = {
  id: "",
  name: "",
  url: "",
  responses: false,
  models: [],
  hasKey: false,
  context: 65536,
  output: 4096,
};
const templates = [
  { name: "DeepSeek", url: "https://api.deepseek.com/v1", model: "deepseek-v4-flash" },
  { name: "OpenAI", url: "https://api.openai.com/v1", model: "" },
  { name: "Ollama", url: "http://127.0.0.1:11434/v1", model: "" },
  { name: "", url: "", model: "" },
];
export function ModelSourcePanel({
  tool,
  api,
}: {
  tool: ModelSourceTool;
  api: NonNullable<LocalAgentsState["modelSource"]>;
}) {
  const listId = useId();
  const load = useRef(api).current;
  const [models, setModels] = useState<string[]>([]);
  const [custom, setCustom] = useState(false);

  const options =
    tool === "claude"
      ? [{ name: "Anthropic", url: "https://api.anthropic.com", model: "" }, templates[3]!]
      : tool === "gemini"
        ? [
            { name: "Gemini", url: "https://generativelanguage.googleapis.com", model: "" },
            templates[3]!,
          ]
        : tool === "codex"
          ? [templates[1]!, templates[3]!]
          : templates;
  const [db, setDb] = useState<ModelSource>();
  const [draft, setDraft] = useState<ModelProfile>();
  const protocol = tool === "dsh" && draft?.responses ? "OpenAI Responses" : modelProtocols[tool];
  const [ids, setIds] = useState("");
  const [key, setKey] = useState("");
  const [noKey, setNoKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const [probing, setProbing] = useState(false);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [preset, setPreset] = useState(0);
  const edit = (p: ModelProfile) => {
    setModels([]);
    setDraft(p);
    setIds(p.models.join(", "));
    setNoKey(!p.hasKey && !!p.id);
    setKey("");
    setConfirm(false);
    setError("");
    setNote("");
  };
  const select = (i: number) => {
    const x = options[i]!;
    setPreset(i);
    edit({ ...blank, name: x.name, url: x.url, models: x.model ? [x.model] : [] });
    setNoKey(x.name === "Ollama");
  };
  useEffect(() => {
    let alive = true;

    load(tool)
      .then((data) => {
        if (!alive || !("items" in data)) return;
        setDb(data);
        setCustom(data.enabled);
      })
      .catch(() => {
        if (alive) setError(t("请在运行 SuperHive 的本机打开此页。"));
      });
    return () => {
      alive = false;
    };
  }, [load, tool]);
  const original = db?.items.find((p) => p.id === draft?.id);
  const loop = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(draft?.url ?? "");
  const retain = original?.hasKey && original.url === draft?.url;
  const close = () => {
    setDraft(undefined);
    setKey("");
    setError("");
    setConfirm(false);
  };
  const write = async (remove = false, probe = false) => {
    if (!db || !draft || busy) return;
    setNote("");
    setModels([]);
    const { id, name, url, context, output, responses } = draft;
    const selected = ids.split(/[,，\s]+/).filter(Boolean);
    if (!remove) {
      if (!name.trim()) return setError(t("请输入服务商名称。"));
      if (!/^https:\/\//i.test(url) && !loop)
        return setError(t("请使用 HTTPS 地址，本机服务可用 HTTP。"));
      if (!key.trim() && !retain && !(loop && noKey))
        return setError(t("请填写密钥，更换地址后需要重新输入。"));
      if (!probe && !selected.length) return setError(t("请输入模型 ID。"));
      if (
        !Number.isInteger(context) ||
        !Number.isInteger(output) ||
        context > 10000000 ||
        context <= output ||
        output < 1
      )
        return setError(t("上下文长度必须大于输出上限。"));
    }
    setBusy(true);
    setProbing(probe);
    setError("");
    try {
      const revision = db.revision;
      const data = await api(
        tool,
        remove
          ? { action: "remove", id, revision }
          : {
              action: probe ? "probe" : "save",
              id,
              revision,
              name,
              url,
              context,
              output,
              responses,
              models: selected,
              key: key.trim(),
              noKey: loop && noKey,
            },
      );
      if ("available" in data) {
        setModels([...new Set(data.available)]);
        setError("");
        setNote(
          data.reachable
            ? t("模型列表接口可访问，尚未验证推理。")
            : t("无法读取模型列表，请核对接口与密钥。") +
                (data.status >= 400 ? " HTTP " + data.status : ""),
        );
        return;
      }
      setDb(data);
      setCustom(data.enabled);
      close();
      setNote(
        remove ? t("已移除。重启对应的 Agent 后生效。") : t("已保存。重启对应的 Agent 后生效。"),
      );
    } catch (e) {
      const code = String((e as { body?: { error?: string } }).body?.error ?? "");
      setError(
        code === "stale"
          ? t("配置已变更，请返回重新打开。")
          : code === "duplicate"
            ? t("服务商名称重复。")
            : code === "limit"
              ? t("服务商数量已达上限。")
              : t("操作失败，请检查地址、密钥和模型 ID。"),
      );
    } finally {
      setProbing(false);
      setBusy(false);
    }
  };
  const toggle = async (activate: boolean) => {
    if (!db || busy) return;
    setBusy(true);
    try {
      const data = await api(tool, {
        action: activate ? "enable" : "disable",
        revision: db.revision,
      });
      if (!("items" in data)) return;
      setDb(data);
      setCustom(data.enabled);
      close();
      setNote(t("重启对应的 Agent 后生效。"));
    } catch {
      setError(t("切换失败，请重新打开配置。"));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="model-source-pane" aria-busy={busy}>
      <div className="model-source-header">
        <strong>{t("模型来源")}</strong>
        {db && (
          <Segmented
            variant="compact"
            aria-label={t("模型来源")}
            value={custom ? "custom" : "native"}
            options={[
              { value: "native", label: t("使用本地配置") },
              { value: "custom", label: t("自定义服务商") },
            ]}
            onChange={(value) => {
              if (busy || custom === (value === "custom")) return;
              setCustom(value === "custom");
              close();
              setNote("");
              if (value === "custom" && !db.items.length) select(0);
            }}
          />
        )}
      </div>
      {!custom && <p>{t("沿用本机 CLI 的登录和模型设置，无需填写 API Key。")}</p>}
      {custom && <p>{protocol + " · " + t("本机同类 Agent 重启后生效，默认使用首个模型。")}</p>}
      {custom && <p>{t("切换后，后续请求可能包含会话历史和项目内容。")}</p>}
      {db && custom !== db.enabled && !draft && (
        <Button disabled={busy} onClick={() => void toggle(custom)}>
          {custom ? t("启用已保存的配置") : t("恢复本地配置")}
        </Button>
      )}
      {!draft && note && <p role="status">{note}</p>}
      {custom && !draft && db && (
        <>
          <div className="model-source-line">
            <strong>{t("自定义服务商")}</strong>
            {tool === "dsh" && (
              <Button size="sm" onClick={() => select(0)}>
                ＋ {t("添加服务商")}
              </Button>
            )}
          </div>
          {db.items.map((p) => (
            <div key={p.id} className="model-source-line">
              <div>
                <strong>{p.name}</strong>
                <p>{p.models.join(" · ")}</p>
              </div>
              <Button size="sm" onClick={() => edit(p)}>
                {t("编辑")}
              </Button>
            </div>
          ))}
        </>
      )}
      {draft && (
        <form
          autoComplete="off"
          noValidate
          onChange={() => setError("")}
          onSubmit={(e) => {
            e.preventDefault();
            if (!confirm) void write();
          }}
        >
          <fieldset disabled={busy}>
            <legend>{draft.id ? t("编辑服务商") : t("添加服务商")}</legend>
            {!draft.id && (
              <Segmented
                className="model-source-presets"
                aria-label={t("添加服务商")}
                value={String(preset)}
                options={options.map((x, i) => ({
                  value: String(i),
                  label: x.name === "Ollama" ? t("本地模型") : x.name || t("自定义"),
                }))}
                onChange={(value) => {
                  if (!busy && Number(value) !== preset) select(Number(value));
                }}
              />
            )}
            <label>
              {t("服务商名称")}
              <Input
                required
                maxLength={60}
                placeholder={t("例如 我的服务商")}
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              />
            </label>
            <label>
              {t("接口地址")}
              <Input
                type="url"
                required
                placeholder="https://example.com/v1"
                value={draft.url}
                onChange={(e) => {
                  setKey("");
                  setNoKey(false);
                  setNote("");
                  setModels([]);
                  setDraft({ ...draft, url: e.target.value });
                }}
              />
            </label>
            <label>
              API Key
              <Input
                type="password"
                autoComplete="new-password"
                required={!retain && !(loop && noKey)}
                disabled={loop && noKey}
                value={key}
                placeholder={retain ? t("已保存，留空保持不变") : t("粘贴服务商提供的密钥")}
                onChange={(e) => {
                  setModels([]);
                  setNote("");
                  setKey(e.target.value);
                }}
              />
            </label>
            {loop && (
              <label className="model-source-inline">
                <Checkbox
                  checked={noKey}
                  onChange={(e) => {
                    setModels([]);
                    setNote("");
                    setNoKey(e.target.checked);
                    setKey("");
                  }}
                />
                {t("本地服务无需密钥")}
              </label>
            )}
            <label>
              {t("模型 ID")}
              <Input
                required
                placeholder={t("使用服务商的模型 ID，多个用逗号分隔")}
                list={listId}
                value={ids}
                onChange={(e) => setIds(e.target.value)}
              />
            </label>
            <datalist id={listId}>
              {models.map((m) => (
                <option key={m} value={m} />
              ))}
            </datalist>
            {tool === "dsh" && (
              <Disclosure summary={t("高级设置")}>
                <label>
                  {t("接口协议")}
                  <Select
                    aria-label={t("接口协议")}
                    value={draft.responses ? "responses" : "chat"}
                    options={[
                      { value: "chat", label: "OpenAI Chat Completions" },
                      { value: "responses", label: "OpenAI Responses" },
                    ]}
                    onChange={(value) => {
                      setNote("");
                      setModels([]);
                      setDraft({ ...draft, responses: value === "responses" });
                    }}
                  />
                </label>
                <div className="model-source-limits">
                  {(["context", "output"] as const).map((k) => (
                    <label key={k}>
                      {k === "context" ? t("上下文长度") : t("最大输出")}
                      <Input
                        type="number"
                        required
                        min={1}
                        max={10000000}
                        value={draft[k] || ""}
                        onChange={(e) => setDraft({ ...draft, [k]: Number(e.target.value) })}
                      />
                    </label>
                  ))}
                </div>
              </Disclosure>
            )}
            <p>{t("密钥保存在本机用户专用文件中，未加密。保存不会发起模型请求。")}</p>
            {note && <p role="status">{note}</p>}
            <div className="model-source-buttons">
              {confirm ? (
                <>
                  <span>{t("移除后，使用此服务商的 Agent 需重新选模型。")}</span>
                  <Button onClick={() => setConfirm(false)}>{t("取消")}</Button>
                  <Button onClick={() => void write(true)}>{t("确认移除")}</Button>
                </>
              ) : (
                <>
                  {draft.id && (
                    <Button
                      variant="ghost"
                      onClick={() => {
                        setNote("");
                        setError("");
                        setConfirm(true);
                      }}
                    >
                      {t("移除")}
                    </Button>
                  )}
                  <Button type="button" variant="ghost" onClick={() => void write(false, true)}>
                    {probing ? t("处理中…") : t("测试连接")}
                  </Button>
                  <span />
                  <Button
                    variant="ghost"
                    onClick={() => {
                      close();
                      setCustom(db?.enabled ?? false);
                      setNote("");
                    }}
                  >
                    {t("取消")}
                  </Button>
                  <Button variant="primary" type="submit">
                    {t("保存并启用")}
                  </Button>
                </>
              )}
            </div>
          </fieldset>
        </form>
      )}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}
