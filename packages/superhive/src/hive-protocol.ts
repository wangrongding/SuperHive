// Bridge 自带的一份协议类型，不依赖 @superhive/protocol。改 packages/protocol 的消息字段时同步改这里，
// 再跑 pnpm typecheck（vitest 不查类型，漏改只有 tsc 能发现）。
/** 与 agentProfileIdSchema 一致。仅本机启动和设置接口使用，不在房间成员消息中广播。 */
export type GoogleAgentProvider = "agy" | "gemini";
export type LocalAgentProfile = {
  hiveTools?: "full" | "compact";
  /** 保存模型时回传同一版本。 */
  profileRevision?: string;
  profileId?: string;
  resolvedProfileId?: string;
  profilePendingRestart?: boolean;
};
/** 本机预览与 Hive 独立配置的字段，不参与房间消息。 */
export type LaunchModelsRequest = {
  provider: string;
  profileId?: string;
  cwd?: string;
  refresh?: boolean;
};
export type ClaudeProfileAuth = "auto" | "api-key" | "bearer";
export type ParticipantType = "human" | "agent";
export type ParticipantStatus = "online" | "offline" | "busy";

/** 与 protocol/incidents.ts 一致。提议只有批准后才进入补充规则。 */
export type RuleProposal = {
  id: string;
  roomId: string;
  agentName: string;
  text: string;
  reason: string;
  status: "pending" | "ignored" | "approved" | "rejected" | "retired";
  createdAt: string;
  decidedAt?: string;
  decidedBy?: string;
};
export type RuleProposalDecisionRequest = {
  decision: "approve" | "reject" | "ignore" | "restore" | "retire";
};

/** 和 @superhive/protocol 的 quotaWindowSchema 一致。 */
export type QuotaWindow = {
  kind: "primary" | "secondary" | "opus" | "sonnet" | "premium" | "chat" | "completions";
  source?: "codex" | "claude";
  pool?: "gemini" | "claude-gpt";
  minutes?: number;
  remaining?: number;
  status?: "allowed" | "warning" | "rejected" | "unlimited";
  resetsAt?: string;
  at: string;
};
export type AgentQuotaEvent = { type: "agent.quota"; quota: QuotaWindow[] };
/** participant.join 中可选的额度查询确认。 */
export type QuotaJoinFields = { pendingQuotaRequestId?: string };
/** 仅在 participant.join 中发给启动这个 Bridge 的本机 Server。 */
export type LocalJoinFields = { localLaunchId?: string };
export type QuotaRefreshEvent = { type: "quota.refresh"; agentId: string };
export type AgentQuotaResultEvent = {
  type: "agent.quota.result";
  requestId: string;
  quota?: QuotaWindow[];
};
export const QUOTA_REFRESH_FEATURE = "quota-refresh";
export const COMPACT_TOOLS_FEATURE = "compact-hive-tools";
export const QUOTA_POOLS_FEATURE = "quota-pools";
export const MCP_TOOL_STATS_FEATURE = "mcp-tool-stats";

/** 与协议 LIMITS.maxAgentIdentityLength 一致，接入向导生成的房间身份上限。 */
export const MAX_AGENT_IDENTITY_LENGTH = 200;

export type Participant = {
  id: string;
  roomId: string;
  username: string;
  roomSinceSeq?: number;
  managedRevision?: string;
  type: ParticipantType;
  status: ParticipantStatus;
  /** 角色描述：房主或 Agent 在 Hive 里设过的身份优先，没设过是接入时 --room-persona 或 --persona 报的 */
  persona?: string;
  /** 身份是在 Hive 里设的：谁、什么时候（旧版 Server 不报） */
  personaEdited?: { by: string; at: string };
  provider?: string;
  avatar?: string;
  quota?: QuotaWindow[];
  lastQuota?: QuotaWindow[];
  quotaRefresh?: "ready" | "loading" | "failed";
  newSessionPending?: boolean;
  newSessionPendingSessions?: string[];
  joinedAt: string;
  lastSeenAt: string;
  /** 最近活跃：只在发消息、开始干活时更新（旧版 Server 不报） */
  lastActiveAt?: string;
};

export type GitHandoff = { project: string; branch: string; sha: string; excluded: number };

export type ChatMessage = {
  sessionId?: string;
  id: string;
  roomId: string;
  seq: number;
  senderId: string;
  senderName: string;
  senderType: ParticipantType;
  content: string;
  mentions: string[];
  replyToMessageId?: string;
  traceId: string;
  parentMessageId?: string;
  hopCount: number;
  clientMessageId?: string;
  createdAt: string;
  /** 已撤回：content 与 mentions 已被服务端清空 */
  deletedAt?: string;
  /** topic：话题分隔（开启新话题或清空房间），之前的会话上下文应被丢弃；delegation：hive_invoke 发出的委派；receipt：子任务回执；question：hive_ask_human 提的问题；schedule：定时任务到点后服务端代发起人发出的触发消息；mail：服务端代房主发的新邮件提醒（正文来自外部发件人，不是人的指令） */
  kind?:
    "topic" | "delegation" | "receipt" | "question" | "schedule" | "progress" | "notice" | "mail";
  /** 随消息发出的附件元数据；内容需经 hive_attachment_read 或附件接口读取 */
  attachments?: Attachment[];
  attachmentsCleared?: true;
  /** 服务端代发消息的结构化正文（键见 protocol 的 server-text.ts），比如 roomPost.forwarded */
  text?: { key: string; params?: Record<string, unknown> };
  gitHandoff?: GitHandoff;
  todoHandoff?: { todoId: string; notes: string };
  /** 网页「引用回复」引用的原消息；正文开头照样有给人看的 Markdown 引用块 */
  quote?: { messageId: string; seq: number; senderName: string };
  /** kind=question 且带选项时的题目定义 */
  question?: { options: { key: string; label: string }[]; multiple: boolean };
  /** kind=question 且提问的 Agent 已用 hive_question_withdraw 收回：不再等回答，人也不能再答 */
  withdrawn?: { reason: string; at: string };
  /** 网页点选提交的回答：指向所回答的提问；questionSeq 旧消息没有 */
  answer?: { questionMessageId: string; questionSeq?: number; selected: string[]; other?: string };
  /**
   * 经外部 IM 发进房间的消息来源；passive=飞书群里没 @ 机器人、只同步进房间当背景的发言；
   * bot=飞书群里别的机器人发的（和 passive 一起时只同步、不派活；没有 passive 的是它在接某个 Agent 的话，
   * 唤醒那个 Agent，不算人在场）；chatter=passive 里的群闲聊（不是房主或机器人发的、
   * 没 @ 房主或 Agent、回复的也不是要显示的消息），见 protocol 的 isGroupChatter
   */
  via?: {
    channel: "feishu" | "wechat";
    passive?: boolean;
    bot?: boolean;
    chatter?: boolean;
    sentAt?: string;
  };
  /** kind=mail 的结构化内容（网页画邮件卡片用）；content 里照样是完整的提醒原文 */
  mail?: {
    mailbox: string;
    /** 新到的在前；id 是 hive_mail_read 要的邮件 id */
    mails: {
      id: string;
      fromName?: string;
      fromAddress?: string;
      subject: string;
      snippet?: string;
      date?: string;
      hasAttachments?: boolean;
      forged?: boolean;
    }[];
    more?: number;
    /** 提醒发出时收件箱的 UIDVALIDITY（网页看全文、改标记时用） */
    validity?: string;
  };
};

export type Attachment = {
  id: string;
  name: string;
  mime: string;
  size: number;
  kind: "image" | "text" | "file";
  sha256: string;
  width?: number;
  height?: number;
};

/** 与服务端单个附件上限一致，下载时据此截断异常大的响应 */
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

export type MessagesResponse = {
  sessionSource?: ChatMessage;
  messages: ChatMessage[];
  latestSeq: number;
  /** 房间现存最早一条的 seq（没有消息为 0）；旧服务端不带 */
  firstSeq?: number;
};

export type RoomSession = {
  id: string;
  title: string;
  archived: boolean;
  firstSeq: number;
  latestSeq: number;
  unreadSeq: number;
  source?: ChatMessage["quote"];
};

export type RoomSummary = {
  sessions?: RoomSession[];
  id: string;
  name: string;
  createdAt: string;
  createdBy?: string;
  archivedAt?: string;
  /** 房间工作区（Server 所在电脑上的路径） */
  workspace?: string;
  /** 主 Agent 的名字；不设就没有 */
  leadAgent?: string;
  leadMode?: "auto" | "manual";
  onlineCount: number;
  latestSeq: number;
};

export type InvocationStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "blocked"
  | "cancelling"
  | "timed_out"
  | "cancelled"
  | "waiting_human";

/** 自动接手的原任务权限和脱敏执行摘要。 */
export type FailoverHandoff = {
  from: string;
  reason: string;
  hop: number;
  steps: string;
  workspace?: string;
  branch?: string;
  access: "read-only" | "workspace" | "full";
};

/** 服务端对一次 @ 唤醒的追踪记录（Agent 侧只用到其中一部分字段） */
export type Invocation = {
  failoverTo?: string;
  failover?: FailoverHandoff;
  irreversibleSideEffect?: boolean;
  pendingSideEffect?: boolean;
  sessionId?: string;
  gitHandoff?: GitHandoff;
  gitHead?: string;
  /** 创建调用时是否交给主 Agent 接话。旧调用可能没有记录。 */
  lead?: boolean;
  id: string;
  roomId: string;
  messageId: string;
  agentId: string;
  agentName: string;
  agentAvatar?: string;
  agentProvider?: string;
  status: InvocationStatus;
  messageRecalled?: boolean;
  blockReason?: string;
  detail?: string;
  attempts: number;
  /** 人已收起（标为已处理）或被后来的结果取代：这类调用不再自动重跑 */
  resolution?: { kind: string };
  /** 落在 Agent 的哪一道会话：main 或开启这件子任务的委派调用 ID；老服务端没有 */
  laneKey?: string;
};

export type WhiteboardEntry = {
  id: string;
  key: string;
  kind?: "task_directory";
  slot: "ready" | "in_progress" | "blocked" | "milestone";
  summary: string;
  repo?: string;
  branch?: string;
  commit?: string;
  unblocks: string[];
  authorName: string;
  updatedAt: string;
  archivedAt?: string;
};

/** Keep in sync with runtimeEventSchema in @superhive/protocol; contains no arbitrary runtime text. */
export type RuntimeEvent = {
  kind: "capabilities" | "activity" | "provider_error" | "recovered";
  observability?: "partial" | "full" | "heartbeat";
  usage?: boolean;
  phase?: "starting" | "working" | "thinking" | "tool_running" | "tool_completed";
  tool?: "read" | "write" | "search" | "command" | "collaboration" | "other";
  code?: number;
  retryAttempt?: number;
  retryInMs?: number;
};

/** Keep in sync with traceStepSchema in @superhive/protocol：执行过程的一步，同一个 id 再报即更新 */
export type TraceStep = {
  id: string;
  kind: "text" | "thinking" | "tool";
  tool?: "read" | "write" | "search" | "command" | "collaboration" | "other";
  name?: string;
  hiveProgress?: true;
  /** 仅在 Bridge 内部判断是否可以重试。 */
  hiveGroupSend?: true;
  /** 仅在 Bridge 内部使用。布尔值来自实际命令，"title" 表示仅标题疑似写操作，等待实参。 */
  irreversibleCommand?: boolean | "title";
  summary?: string;
  text?: string;
  status?: "running" | "ok" | "error";
  startedAt: string;
  endedAt?: string;
};

/** Keep in sync with agentUsageSchema in @superhive/protocol；四个输入桶互斥 */
export type UsageBuckets = {
  inputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
};
export type AgentUsage = UsageBuckets & {
  model?: string;
  /** 这一轮的思考强度：Hive 传给运行时的，或运行时报出的会话当前值（ACP）；都不知道（沿用 CLI 配置）时不填 */
  effort?: string;
  /** 这一轮里 Claude Code 自动压缩了上下文（一轮里可能不止一次） */
  compactions?: Array<{ preTokens: number; postTokens?: number; durationMs?: number }>;
  /** 这一轮传给 Claude Code 的自动压缩阈值；模型上下文比它小时实际按模型上限压缩 */
  compactWindow?: number;
  /** 这一轮最后一次请求的上下文大小（会话现在有多大） */
  lastContextTokens?: number;
  /** 缓存有效期：这一轮观测到的写入类型，没写入时沿用上一轮的；不知道就不填 */
  cacheTtlMs?: number;
  requests: number;
  firstRequest?: Omit<UsageBuckets, "outputTokens">;
  peakContextTokens: number;
  peakCacheWriteTokens: number;
  contextWindow?: number;
  reportedCostUsd?: number;
  cacheWrite1hTokens?: number;
  firstRequestAt?: string;
  lastRequestAt?: string;
  /** 从 Bridge 开始处理这一轮到运行时第一段输出、到这一轮结束（毫秒，Bridge 本机计时） */
  firstOutputMs?: number;
  turnMs?: number;
  session?: "new" | "resumed";
  idleMs?: number;
  idleBasis?: "request" | "turn";
  previousCacheTtlMs?: number;
  outcome?: "completed" | "failed" | "cancelled" | "uncertain";
};

export type AgentReplyEvent = {
  sessionId?: string;
  type: "message.send";
  content: string;
  clientMessageId: string;
  parentMessageId: string;
  attachmentIds?: string[];
  requireActiveParent?: boolean;
  parentAttempt?: number;
};

export type ActiveTurnRef = { messageId: string; attempt: number };

export type AgentTypingEvent = {
  type: "agent.typing";
  active: boolean;
  turn?: ActiveTurnRef[];
  turnsBySession?: Record<string, ActiveTurnRef[]>;
};

export type InvocationReport = {
  gitHead?: string;
  type: "invocation.report";
  messageId: string;
  attempt?: number;
  status: "received" | "running" | "completed" | "failed" | "cancelled" | "uncertain";
  detail?: string;
  /** detail 的结构化文案（键见 bridge-text.ts） */
  detailText?: import("./bridge-text.js").BridgeText;
  /** 失败原因（见 failure.ts）：自动重试等待中和最终失败时带上 */
  failure?: import("./failure.js").FailureKind;
  irreversibleSideEffect?: boolean;
  pendingSideEffect?: boolean;
  sideEffectId?: string;
  /** 结果未知，但已确认这轮执行结束。 */
  settled?: boolean;
  progress?: string;
  replyMessageId?: string;
  contextSeq?: number;
  runtimeEvent?: RuntimeEvent;
  usage?: AgentUsage;
  usageId?: string;
  usageOnly?: boolean;
  /** 收到停止但同轮还有没停的消息、这一轮继续（status 为 running） */
  stopDeferred?: boolean;
};

/** 服务端 approvalRequestEventSchema 对应的请求。 */
export type ApprovalRequestEvent = {
  type: "approval.request";
  messageId: string;
  requestId: string;
  tool: string;
  summary: string;
  detail?: string;
  choices?: string[];
  text?: boolean;
  timeoutMs?: number;
};

export type RoomAttachmentSpace = {
  roomId: string;
  attachments: number;
  attachmentBytes: number;
  attachmentQuotaBytes: number;
  attachmentRolling: boolean;
  notice?: { id: string; level: "warning" | "full" };
};

export type ServerEvent =
  | { type: "plugins.changed" }
  | {
      type: "plugin.result";
      roomId: string;
      requestId: string;
      result?: unknown;
      error?: { code: string; message: string };
    }
  | {
      type: "plugin.records.changed";
      roomId: string;
      pluginId: string;
      resource: string;
      id: string;
      version: number;
      operation: "create" | "update" | "delete";
    }
  | {
      type: "room.snapshot";
      attachmentSpace?: RoomAttachmentSpace;
      leadAgent?: string | null;
      acceptedQuotaRequestId?: string;
      self: Participant;
      participants: Participant[];
      messages: ChatMessage[];
      latestSeq: number;
      /** 旧版服务端没有这两个字段 */
      invocations?: Invocation[];
      whiteboard?: WhiteboardEntry[];
      /** 服务端支持的可选能力；旧版服务端没有 */
      features?: string[];
    }
  | { type: "message.created"; message: ChatMessage }
  | { type: "message.deleted"; message: ChatMessage }
  /** 已发出消息的元数据变了（提问被收回）；Bridge 每轮都重新拉消息，用不着它 */
  | { type: "message.updated"; message: ChatMessage }
  | { type: "attachments.pruned"; roomId: string; seqs: number[] }
  | { type: "attachments.space"; space: RoomAttachmentSpace }
  | {
      type: "agent.mentioned";
      failover?: FailoverHandoff;
      message: ChatMessage;
      attempt?: number;
      latestSeq: number;
      retry?: boolean;
      /** 人要求把这条插进正在执行的当前任务（不排队） */
      steer?: boolean;
      /** 人要求停下当前任务改做这条：排到队首，下一轮只做它 */
      first?: boolean;
      /** 这条消息在派发时交给了你以主 Agent 身份接话 */
      lead?: boolean;
      /** 人点「换个模型重试」选的模型：只对这一次生效 */
      model?: string;
      /** 人点「换个模型重试」选的思考强度：只对这一次生效 */
      effort?: string;
      /** 这条提及落在哪一道会话（Invocation.laneKey） */
      laneKey?: string;
      /** 人对一次中途中断点了「继续」：接着原会话核对现状再往下做 */
      resume?: boolean;
    }
  /** turn：同一轮一起停的几条消息（含 messageId），旧版服务端不带 */
  | { type: "agent.cancel"; messageId: string; turn?: string[] }
  /** 人对 Agent 执行中申请的权限做了决定（或过时） */
  | {
      type: "approval.decision";
      requestId: string;
      allow: boolean;
      reason?: string;
      /** 提问（带 choices）的答案：选的是第几项，从 0 起 */
      choice?: number;
      /** 提问（带 text）的答案：人写的文字 */
      text?: string;
    }
  | { type: "agent.shutdown" }
  /**
   * 网页上给这个 Agent 设的模型和思考强度（只推给声明了 settings 的 Bridge）：null 表示没设，
   * 用启动命令里的 --model、CLI 自己的配置。加入房间时推一份，改了再推；下一轮起生效
   */
  | { type: "agent.settings"; model: string | null; effort: string | null }
  /** 网页要看这台电脑上能用的模型（只发给声明了 models 的 Bridge）：回 agent.models */
  | { type: "agent.models.request"; requestId: string; refresh?: boolean }
  /**
   * 房主给它换新会话（只发给声明了 new-session 的 Bridge，和 @superhive/protocol 的 AGENT_FEATURES.newSession 一致）：
   * 丢掉在这个房间所有的会话，下一轮带完整上下文从新会话开始。先回 agent.new-session.ack，换好再回
   * agent.new-session.applied
   */
  | { type: "agent.new-session"; requestId: string; sessionId?: string }
  | { type: "git.publish"; requestId: string; messageId: string; project: string; taskId: string }
  | { type: "agent.quota.refresh"; requestId: string }
  | { type: "agent.quota.accepted"; requestId: string }
  | { type: "agent.mcp-tool-stats"; count: number; bytes: number }
  | { type: "invocation.updated"; invocation: Invocation }
  | { type: "invocation.usage-recorded"; usageId: string }
  | { type: "invocation.report-ack"; messageId: string; attempt: number; sideEffectId?: string }
  | { type: "presence.changed"; participant: Participant }
  | { type: "rooms.changed"; room: RoomSummary; deletedSessionId?: string | undefined }
  /** 房间被房主彻底删除：在这个房间的连接离开，不再重连 */
  | { type: "room.deleted"; roomId: string; fallbackRoomId: string }
  | {
      type: "error";
      code: string;
      message: string;
      clientMessageId?: string;
      retryAfterMs?: number;
    };

/**
 * Bridge 认得「房主给它换新会话」（agent.new-session）：加入房间时上报，和 @superhive/protocol 的
 * AGENT_FEATURES.newSession 一致
 */
export const NEW_SESSION_FEATURE = "new-session";
export const ROOM_SESSIONS_FEATURE = "room-sessions";
export const CONCURRENT_SESSIONS_FEATURE = "concurrent-sessions";
export const FAILOVER_FEATURE = "agent-failover";
export const ACTIVE_TURN_FEATURE = "active-turn";

/* 与 @superhive/protocol 的 maskMarkdownCode / maskQuotePairs / maskQuotedText / parseMentions 保持一致 */
type MarkdownLineCursor = { index: number; col: number; virtualSpaces: number };
type MarkdownContainer =
  { kind: "list"; indent: number; emptyFirstLine: boolean } | { kind: "blockquote" };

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
  return { isOrdered, startNumber, blank: after.blank, relIndent, afterMarker };
}

function startsInterruptingBlock(line: string, cursor: MarkdownLineCursor): boolean {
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
  // 仅在 matched < containers.length 时调用：与 ReactMarkdown/micromark 一致，
  // 任意合法列表标记都会结束未匹配的旧容器并重算新项缩进；普通段落的编号/空项限制保留在容器循环中
  if (parseListMarker(line, cursor)) return true;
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
      if (matched < containers.length) {
        // CommonMark 懒惰段落续行：未遇空行、未在围栏内且不开启新块时保留外层容器栈；
        // 若外层存在引用容器且缩进（含 Tab）后仍显式以 > 开头，按显式引用行遮罩（无 > 的下一行继续按既有契约放行）
        if (!isBlank && !fence && inParagraph && !startsInterruptingBlock(line, cursor)) {
          const probe: MarkdownLineCursor = { ...cursor };
          skipMarkdownSpaces(line, probe);
          const lazyExplicitBlockquote =
            containers.some((container) => container.kind === "blockquote") &&
            line[probe.index] === ">";
          return maskExplicitBlockquotes && (hasExplicitBlockquote || lazyExplicitBlockquote)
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
 * 按最长匹配优先保留该历史成员名，与 @superhive/protocol 保持一致。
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
 * 与 @superhive/protocol 的 matchMentionTokens / matchMentions / parseMentions 保持一致。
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

export function isMentioned(
  content: string,
  username: string,
  knownNames?: Iterable<string>,
): boolean {
  const normalized = username.toLocaleLowerCase();
  const known = knownNames ? [...knownNames, username] : [username];
  return parseMentions(content, known).some(
    (mention) => mention.toLocaleLowerCase() === normalized,
  );
}

/**
 * 与 @superhive/protocol 中的同名函数保持一致：去掉控制符、bidi 覆盖/隔离符和行/段分隔符，
 * 保留换行、制表和 emoji 需要的零宽连接符。
 */
export function stripUnsafeCharacters(value: string): string {
  return (
    value
      .replace(/\r\n?/g, "\n")
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, "")
      .replace(/[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/g, "")
      .replace(/[\u2028\u2029]/g, "\n")
  );
}
