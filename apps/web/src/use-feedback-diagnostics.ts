import { useCallback, useEffect, useState } from "react";
import type { FeedbackDiagnostics, Incident, MetaResponse, Participant } from "@superhive/protocol";
import { desktopBridge } from "./desktop-bridge";
import { explainFailure, invocationFailureHelp } from "./failure-help";
import {
  agentDiagnostics,
  agentFacts,
  failuresDiagnostics,
  feedbackBuild,
  feedbackDiagnostics,
  incidentFeedback,
  invocationDiagnostics,
  logDiagnostics,
  runtimeDiagnostics,
  targetPrefill,
  FEEDBACK_LOG_LINES,
  type FeedbackSection,
  type FeedbackTarget,
} from "./feedback";
import { t } from "./i18n";
import type { LocalAgentsState } from "./local-agents";

export type FeedbackSource = {
  local: LocalAgentsState;
  meta: MetaResponse | undefined;
  participants: readonly Participant[];
  recentIncident?: Incident | undefined;
  target?: FeedbackTarget | undefined;
  loadDiagnostics?: (() => Promise<FeedbackDiagnostics>) | undefined;
};

export type DiagnosticBlock = FeedbackSection & {
  loading?: string;
  retry?: () => void;
  empty?: string;
};

// 每个来源独立重试。切换到另一个 Agent 或连接时，旧请求的结果不能进入新报告。
function useDiagnostic<T>(load: (() => Promise<T>) | undefined) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ load: typeof load; attempt: number; value?: T }>();
  useEffect(() => {
    if (!load) return;
    let active = true;
    load().then(
      (value) => {
        if (active) setResult({ load, attempt, value });
      },
      () => {
        if (active) setResult({ load, attempt });
      },
    );
    return () => {
      active = false;
    };
  }, [load, attempt]);
  const current = result?.load === load && result?.attempt === attempt ? result : undefined;
  const pending = Boolean(load && !current);
  const failed = current && current.value === undefined;
  return {
    data: current?.value,
    status: (label: string) =>
      pending ? { loading: label } : failed ? { retry: () => setAttempt(attempt + 1) } : {},
  };
}

export function useFeedbackDiagnostics({
  local,
  meta,
  participants,
  recentIncident,
  target,
  loadDiagnostics,
}: FeedbackSource) {
  const localMode = local.enabled ? local.mode : undefined;
  const { agentClis, refreshAgents, logs: loadLogs } = local;
  const targetName =
    target?.kind === "invocation" ? target.invocation.agentName : target?.agentName;
  const localAgent = targetName
    ? local.agents.find(
        (agent) => agent.name.toLocaleLowerCase() === targetName.toLocaleLowerCase(),
      )
    : undefined;
  const logAgentId = localAgent?.id;
  const readLog = useCallback(() => loadLogs(logAgentId!), [loadLogs, logAgentId]);
  const logs = useDiagnostic(logAgentId ? readLog : undefined);
  const server = useDiagnostic(loadDiagnostics);
  const cli = useDiagnostic(localMode === "local" ? agentClis : undefined);
  const runtimes = cli.data?.tools.filter((tool) => tool.status !== "notInstalled") ?? [];
  useEffect(() => {
    if (localMode === "local") void refreshAgents().catch(() => undefined);
  }, [localMode, refreshAgents]);

  const facts = targetName
    ? agentFacts({
        name: targetName,
        participants,
        localAgents: local.agents,
        localMode,
        runtimes,
        server: meta?.feedback?.version ?? feedbackBuild.version,
        ...(target?.kind === "invocation" && target.invocation.usage?.model
          ? { model: target.invocation.usage.model }
          : {}),
      })
    : undefined;
  const help =
    target?.kind === "invocation"
      ? invocationFailureHelp(target.invocation, facts?.provider)
      : localAgent?.lastError
        ? explainFailure({ text: localAgent.lastError, provider: localAgent.provider })
        : undefined;
  const prefill =
    target && facts ? targetPrefill(target, facts, help, localAgent?.lastError) : undefined;

  const sections: DiagnosticBlock[] = [];
  if (target?.kind === "invocation") {
    sections.push({
      id: "invocation",
      title: t("这次调用"),
      text: invocationDiagnostics(target.invocation, help),
    });
  }
  if (facts) sections.push({ id: "agent", title: t("这个 Agent"), text: agentDiagnostics(facts) });
  if (logAgentId) {
    sections.push({
      id: "logs",
      title: t("Agent 日志（最后 {0} 行，已脱敏）", { 0: FEEDBACK_LOG_LINES }),
      text: logDiagnostics(logs.data ?? []),
      code: true,
      ...(!logs.data?.length ? { empty: t("暂无日志") } : {}),
      ...logs.status(t("正在读取日志…")),
    });
  }
  if (loadDiagnostics) {
    const localNames = new Set(local.agents.map((agent) => agent.name.toLocaleLowerCase()));
    const failures = server.data?.failures ?? [];
    sections.push({
      id: "failures",
      title: t("最近失败的调用"),
      text: failures.length
        ? failuresDiagnostics(failures, (failure) =>
            localNames.has(failure.agentName.toLocaleLowerCase())
              ? (runtimes.find((runtime) => runtime.tool === failure.provider)?.version ??
                undefined)
              : undefined,
          )
        : "",
      ...(!failures.length ? { empty: t("近期无失败") } : {}),
      ...server.status(t("正在读取…")),
    });
  }
  const outdated = [
    ...new Set([
      ...local.agents.filter((agent) => agent.outdated).map((agent) => agent.name),
      ...participants
        .filter((member) => member.type === "agent" && member.outdated)
        .map((member) => member.username),
    ]),
  ];
  sections.push({
    id: "runtimes",
    title: t("Agent 运行时"),
    text: runtimeDiagnostics({ runtimes, outdated }),
    ...cli.status(t("正在读取运行时版本…")),
  });
  sections.push({
    id: "environment",
    title: t("环境与版本"),
    text: feedbackDiagnostics({
      build: meta?.feedback?.version
        ? { version: meta.feedback.version, commit: meta.feedback.commit }
        : feedbackBuild,
      runMode: desktopBridge()
        ? t("客户端")
        : meta?.feedback?.runMode === "source"
          ? t("源码")
          : meta?.feedback?.runMode === "npm"
            ? "npm"
            : t("未知"),
      platform:
        local.mode === "local" ? (local.hostPlatform ?? navigator.platform) : navigator.platform,
      userAgent: navigator.userAgent,
      host: server.data?.host,
    }),
  });
  const incident = recentIncident ? incidentFeedback(recentIncident) : undefined;
  if (incident) {
    sections.push({ id: "incident", title: t("附上最近故障单摘要"), text: incident.summary });
  }
  return { prefill, incident, sections };
}
