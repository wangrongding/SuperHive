import {
  AGENT_FEATURES,
  failoverHandoffSchema,
  serverText,
  supportsReadOnlyAccess,
  zhText,
  type Invocation,
  type LocalAgent,
  type LocalAgentAccess,
  type Participant,
  type TraceStep,
} from "@superhive/protocol";
import type { HiveDatabase } from "./database.js";

const maxHandoffs = 2;
const windowMs = 3 * 60_000;

/** 连续两个独立失败才降级。正常完成任意一轮就立即恢复，不用等计时器。 */
export class ProviderHealth {
  private readonly failures = new Map<string, { at: number; until: number; id: string }>();

  record(provider: string, id: string, now: number, succeeded = false): void {
    if (succeeded) {
      this.failures.delete(provider);
      return;
    }
    const previous = this.failures.get(provider);
    if (previous?.id === id) return;
    const until = previous && now - previous.at < windowMs ? now + windowMs : 0;
    this.failures.set(provider, { at: now, until, id });
  }

  degraded(provider: string, now: number): boolean {
    return (this.failures.get(provider)?.until ?? 0) > now;
  }
}

function failureReason({ status, failure }: Invocation) {
  switch (failure) {
    case "network":
      return serverText("failover.network");
    case "quota":
    case "billing":
      return serverText("failover.quota");
    case "auth":
      return serverText("failover.auth");
    case "model_unavailable":
      return serverText("failover.model");
    case "provider_error":
    case "rate_limited":
    case "overloaded":
      return serverText("failover.provider");
    default:
      return serverText(status === "timed_out" ? "failover.timeout" : "failover.failed");
  }
}

// 执行过程只供实时查看。交接只用枚举化的工具类别与状态，绝不复制命令、思考或错误正文。
function stepSummary(steps: Iterable<TraceStep>) {
  const labels = {
    read: "读取",
    write: "写入",
    search: "搜索",
    command: "命令",
    collaboration: "协作",
    other: "工具",
  };
  const recent: string[] = [];
  for (const step of steps) {
    if (step.kind !== "tool") continue;
    // 即使 Bridge 失联，最后一个未结束的工具仍然是不能转交的证据。
    if (step.status !== "ok" && step.status !== "error") return;
    const state = step.status === "ok" ? "完成" : "失败";
    recent.push(labels[step.tool ?? "other"] + state);
  }
  return recent.slice(-10).join("、") || "未收到工具记录";
}

function compatible(agent: Pick<LocalAgent, "provider" | "access">, access: LocalAgentAccess) {
  // OpenClaw 用自己的权限配置，无法为接手的任务单独收窄权限。
  if (agent.provider === "openclaw" && access !== "full") return false;
  return access === "read-only"
    ? supportsReadOnlyAccess(agent.provider)
    : agent.access !== "read-only";
}

type Services = {
  clock: () => number;
  guest: (participant: Participant) => boolean;
  local: () => LocalAgent[];
  connected: (member: Participant, sessionId: string | undefined, workspace: string) => boolean;
  /** 仅返回已核实的本次派发目录；不能接手其他成员的独占 worktree。 */
  workspace: (
    invocation: Invocation,
  ) => { workspace: string; branch?: string | undefined } | undefined;
};

export class AgentFailover {
  private readonly health = new ProviderHealth();

  constructor(
    private readonly database: HiveDatabase,
    private readonly services: Services,
  ) {}

  succeeded(invocation: Invocation): void {
    const agent = this.database.getParticipant(invocation.agentId);
    if (agent?.managedRevision && agent.provider)
      this.health.record(agent.provider, invocation.id, this.services.clock(), true);
  }

  /** 复用同名成员 ID 之前核验配置，避免普通接入或旧客户端从快照补跑。 */
  canReconnect(
    room: string,
    name: string,
    id?: string,
    features?: readonly string[],
    retryId?: string,
  ) {
    const member = this.database.findParticipant(room, name);
    if (!member) return true;
    const pending = this.database
      .connection()
      .prepare(
        "SELECT failover_handoff, session_id FROM invocations WHERE agent_id = ? AND failover_handoff IS NOT NULL AND (id = ? OR (resolution_kind IS NULL AND status IN ('queued','running','timed_out','cancelling')))",
      )
      .all(member.id, retryId ?? null) as { failover_handoff: string; session_id: string | null }[];
    if (!pending.length) return true;
    const agent = id && this.database.getLocalAgent(id);
    if (!agent || !features?.includes(AGENT_FEATURES.failover)) return false;
    return pending.every((item) => {
      const { recipient, access } = JSON.parse(item.failover_handoff);
      return (
        recipient === id &&
        compatible(agent, access) &&
        (!item.session_id || features.includes(AGENT_FEATURES.roomSessions))
      );
    });
  }

  /** 私有绑定不经过协议下发。 */
  handoff(invocation: Invocation) {
    // 普通消息快照无需逐条查库。交接建调用时总是同时设置独立的 lane_key。
    if (invocation.laneKey !== invocation.id) return;
    const raw = this.database
      .connection()
      .prepare("SELECT failover_handoff FROM invocations WHERE id = ?")
      .pluck()
      .get(invocation.id) as string | null;
    return raw ? failoverHandoffSchema.parse(JSON.parse(raw)) : undefined;
  }

  private choose(
    source: Participant,
    access: LocalAgentAccess,
    current: Invocation,
    lead: string | undefined,
    agents: LocalAgent[],
    workspace: string,
  ) {
    const { database, services } = this;
    const tried = new Set(
      database.invocationsForMessage(current.messageId).map((item) => item.agentId),
    );
    const now = services.clock();
    const queued = new Map<string, number>();
    for (const item of database.listUnfinishedInvocations(current.roomId))
      if (item.status === "queued") queued.set(item.agentId, (queued.get(item.agentId) ?? 0) + 1);
    const candidates = database.listParticipants(current.roomId).flatMap((member) => {
      if (
        member.type !== "agent" ||
        !member.managedRevision ||
        tried.has(member.id) ||
        member.hidden ||
        member.roomBlocked ||
        member.status === "offline" ||
        !member.provider ||
        this.health.degraded(member.provider, now) ||
        services.guest(member) ||
        !services.connected(member, current.sessionId, workspace) ||
        !database.agentAllowed(current.roomId, member.username)
      )
        return [];
      const id = database.getParticipantManagedAgentId(member.id);
      const agent = agents.find((item) => item.id === id);
      if (
        !agent ||
        agent.status !== "running" ||
        agent.accessPendingRestart ||
        !compatible(agent, access)
      )
        return [];
      const same = member.provider === source.provider;
      const depth = queued.get(member.id) ?? 0;
      const busy = member.status === "busy" || agent.busy === true;
      if (same && (busy || depth)) return [];
      const rank = same ? 2 : member.username.toLowerCase() === lead?.toLowerCase() ? 0 : 1;
      return [{ member, rank, busy, depth, active: member.lastActiveAt ?? member.lastSeenAt }];
    });
    return candidates.sort(
      (a, b) =>
        a.rank - b.rank ||
        Number(a.busy) - Number(b.busy) ||
        a.depth - b.depth ||
        b.active.localeCompare(a.active) ||
        a.member.username.localeCompare(b.member.username),
    )[0]?.member;
  }

  private rootTask(current: Invocation) {
    const { database, services } = this;
    if (
      current.requesterType !== "human" ||
      current.parentInvocationId ||
      current.continuation ||
      current.gitHandoff
    )
      return;
    const message = database.getMessage(current.messageId);
    const room = database.getRoom(current.roomId);
    if (
      !room ||
      room.archivedAt ||
      !message ||
      message.deletedAt ||
      message.kind ||
      message.senderType !== "human" ||
      message.senderId !== current.requesterId ||
      message.roomId !== current.roomId ||
      message.sessionId !== current.sessionId ||
      message.via?.passive ||
      message.via?.bot ||
      message.answer ||
      message.parentMessageId ||
      (message.replyToMessageId &&
        database.getMessage(message.replyToMessageId)?.kind === "question") ||
      (message.sessionId && database.session(room.id, message.sessionId)?.archived !== 0) ||
      database.getRoomRelay(message.id) ||
      database.scheduleForInvocation(current.id)
    )
      return;
    const requester = database.getParticipant(message.senderId);
    if (
      !requester ||
      requester.type !== "human" ||
      requester.roomId !== room.id ||
      services.guest(requester)
    )
      return;

    return { room, message };
  }

  /** 离线排队是正常状态。只有原本机进程已经丢失的房主任务才在宽限期后转为超时。 */
  lostQueue(item: Invocation) {
    const id = this.database.getParticipantManagedAgentId(item.agentId);
    if (!id || !this.rootTask(item)) return false;
    const agent = this.services.local().find((a) => a.id === id);
    return !!agent && agent.pid == null && agent.status !== "stopped";
  }

  /** 只从已确认的失败出口调用。重读原调用、数接力、建新调用、收起失败和写提示同进退。 */
  claim(event: Invocation, steps: Iterable<TraceStep>) {
    const { database, services } = this;
    const db = database.connection();
    return db
      .transaction(() => {
        const current = database.getInvocation(event.id);
        if (
          !current ||
          current.attempts !== event.attempts ||
          current.status !== event.status ||
          !["failed", "timed_out"].includes(current.status) ||
          current.resolution ||
          current.failoverTo ||
          current.irreversibleSideEffect ||
          current.pendingSideEffect ||
          current.replyMessageId ||
          current.questionMessageId ||
          database.questionStopped(current) ||
          database.deferredQuestion(current) ||
          current.blockReason ||
          ["refused", "invalid_request", "session_invalid"].includes(current.failure ?? "") ||
          [
            "bridge.unsafe",
            "bridge.worktreeBusy",
            "bridge.worktreeCheckBeforeContinue",
            "bridge.crashedIrreversible",
          ].includes(current.detailText?.key ?? "")
        )
          return;
        const source = database.getParticipant(current.agentId);
        if (
          !source?.managedRevision ||
          !source.provider ||
          source.hidden ||
          source.roomBlocked ||
          services.guest(source)
        )
          return;
        this.health.record(source.provider, current.id + "/" + current.attempts, services.clock());
        const summary = stepSummary(steps);
        if (!summary) return;
        const task = this.rootTask(current);
        if (!task) return;
        const { room, message } = task;
        const hops = db
          .prepare(
            "SELECT count(*) FROM invocations WHERE message_id = ? AND failover_handoff IS NOT NULL",
          )
          .pluck()
          .get(message.id) as number;
        if (hops >= maxHandoffs) return;
        const agents = services.local();
        const id = database.getParticipantManagedAgentId(source.id);
        const origin = agents.find((item) => item.id === id);
        if (!origin || origin.accessPendingRestart || origin.status === "stopped") return;
        // 断线可能只是失联。已经开工且进程仍在时，等 Bridge 明确上报已停。
        if (
          origin.pid != null &&
          (current.detailText?.key === "invocation.stale" ||
            current.detailText?.key === "invocation.unacknowledged")
        )
          return;
        const location = services.workspace(current);
        if (!location) return;
        const previous = this.handoff(current);
        if (
          previous &&
          (previous.workspace !== location.workspace || previous.branch !== location.branch)
        )
          return;
        const access = previous?.access ?? origin.access;
        const agent = this.choose(
          source,
          access,
          current,
          room.leadAgent,
          agents,
          location.workspace,
        );
        if (!agent) return;
        const reason = failureReason(current);
        const hop = hops + 1;
        const handoff = failoverHandoffSchema.parse({
          from: source.username,
          reason: zhText(reason),
          hop,
          access,
          steps: summary,
          ...location,
        });
        const { invocation, created } = database.createInvocation({
          message,
          agent,
          status: "queued",
        });
        if (!created) return;
        // 单开一道，避免接班人的其它会话或排队消息混进原任务。
        db.prepare("UPDATE invocations SET failover_handoff = ?, lane_key = id WHERE id = ?").run(
          JSON.stringify({
            ...handoff,
            recipient: database.getParticipantManagedAgentId(agent.id),
          }),
          invocation.id,
        );
        database.setProgressCount(invocation.id, database.progressCount(current.id));
        const text = serverText("notice.failover", {
          seq: message.seq,
          from: source.username,
          to: agent.username,
          reason,
          hop,
        });
        const content = zhText(text);
        db.prepare(
          `UPDATE invocations SET failover_to = ?, resolution_kind = 'superseded', resolved_at = ?,
        resolution_note = ?, resolution_note_text = ? WHERE id = ?`,
        ).run(
          invocation.id,
          new Date(services.clock()).toISOString(),
          content.slice(0, 200),
          JSON.stringify(text),
          current.id,
        );
        const notice = database.createMessage(agent, {
          content,
          text,
          kind: "notice",
          clientMessageId: "failover-" + current.id,
          ...(message.sessionId ? { sessionId: message.sessionId } : {}),
        });
        return {
          message,
          agent,
          notice,
          resolved: database.getInvocation(current.id)!,
          queued: database.getInvocation(invocation.id)!,
        };
      })
      .immediate();
  }
}
