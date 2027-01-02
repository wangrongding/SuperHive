import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  AGENT_FEATURES,
  LIMITS,
  localAgentSchema,
  serverEventSchema,
  type LocalAgent,
  type LocalAgentAccess,
  type LocalAgentProvider,
  type ServerEvent,
} from "@superhive/protocol";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AgentFailover, ProviderHealth } from "./agent-failover.js";
import { buildApp } from "./app.js";
import { HiveDatabase } from "./database.js";
import type { SpawnAgent } from "./local-agents.js";
import { Peer } from "./test-peer.js";
import { worktreeGit } from "./worktrees.js";

// PR 预合并检出通常是分离 HEAD。正向接力只使用这个有明确分支的独立仓库。
let workspace: string;
beforeAll(async () => {
  workspace = realpathSync.native(mkdtempSync(join(tmpdir(), "hive-failover-repo-")));
  const git = async (...args: string[]) => {
    const result = await worktreeGit(workspace, args);
    expect(result.code, result.stderr).toBe(0);
  };
  await git("init", "-b", "main");
  await git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--allow-empty",
    "-m",
    "fixture",
  );
});
afterAll(() => {
  if (workspace) rmSync(workspace, { recursive: true, force: true, maxRetries: 3 });
});

const closers: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});
const roomId = "general";
const token = "test-failover";
type Mention = Extract<ServerEvent, { type: "agent.mentioned" }>;
const nextTask = async (peer: Peer) =>
  (await peer.next((e) => e.type === "agent.mentioned")) as Mention;

async function setup(sweep = false, pid?: number) {
  let now = Date.now();
  const ids = new Map<string, string>();
  const spawn: SpawnAgent = (_command, args, opts) => {
    ids.set(args.find((a) => a.startsWith("--name="))!.slice(7), opts.env.HIVE_AGENT_LAUNCH_ID!);
    let end: (code: number) => void;
    return {
      pid,
      onOutput() {},
      onExit(listener) {
        end = listener;
      },
      kill() {
        end(0);
      },
    };
  };
  const app = await buildApp({
    databasePath: ":memory:",
    token,
    staticDir: "/definitely-not-present",
    incidentRepo: false,
    ...(sweep ? { now: () => now, invocationSweepMs: 20 } : {}),
    localAgents: {
      cli: { command: "node", args: ["cli.js"] },
      serverUrl: "http://127.0.0.1:0",
      spawn,
      probe: async () => ({ installed: true, version: null }),
    },
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  closers.push(() => app.close());
  const port = (app.server.address() as AddressInfo).port;
  const { hiveDatabase: db, localSecret } = app as unknown as {
    hiveDatabase: HiveDatabase;
    localSecret: string;
  };
  const auth = (
    await app.inject({
      method: "GET",
      url: "/api/local/session",
      headers: { "x-hive-owner": localSecret },
    })
  ).json();
  const connect = async (
    name: string,
    provider?: LocalAgentProvider,
    managed = true,
    features: string[] = [AGENT_FEATURES.failover, AGENT_FEATURES.roomSessions],
  ) => {
    const peer = await Peer.connect("ws://127.0.0.1:" + port + "/ws");
    closers.push(() => peer.socket.close());
    peer.send({
      type: "participant.join",
      username: name,
      roomId,
      token,
      participantType: provider ? "agent" : "human",
      provider,
      ...(managed && provider
        ? { localLaunchId: ids.get(name), workspace: { cwd: workspace } }
        : {}),
      features,
    });
    const snapshot = await peer.next((e) => e.type === "room.snapshot" || e.type === "error");
    if (snapshot.type !== "room.snapshot")
      throw new Error(snapshot.type === "error" ? snapshot.code : snapshot.type);
    return { peer, snapshot };
  };
  const owner = (await connect("owner")).peer;
  const agent = async (
    name: string,
    provider: LocalAgentProvider,
    access: LocalAgentAccess = "read-only",
    features?: string[],
  ) => {
    const res = await app.inject({
      method: "POST",
      url: "/api/local/agents",
      headers: { "x-hive-owner": auth.ownerToken },
      payload: {
        name,
        provider,
        access,
        ...(access === "read-only" ? {} : { cwd: workspace }),
      },
    });
    expect(res.statusCode, res.body).toBe(201);
    await vi.waitFor(() => expect(ids.has(name)).toBe(true));
    const { peer, snapshot } = await connect(name, provider, true, features);
    expect(snapshot.self.managedRevision).toBeTruthy();
    return peer;
  };
  const task = async (peer: Peer, name: string, sessionId?: string) => {
    owner.send({
      type: "message.send",
      content: "@" + name + " check this",
      clientMessageId: randomUUID(),
      sessionId,
    });
    const mention = await nextTask(peer);
    const messageId = mention.message.id;
    peer.send({ type: "invocation.report", messageId, status: "running", attempt: 1 });
    const event = await owner.next(
      (e) =>
        e.type === "invocation.updated" &&
        e.invocation.messageId === messageId &&
        e.invocation.status === "running",
    );
    if (event.type !== "invocation.updated") throw new Error("Missing invocation");
    return event.invocation;
  };
  const outcome = async (peer: Peer, messageId: string, more: Record<string, unknown> = {}) => {
    peer.send({
      type: "invocation.report",
      messageId,
      status: "failed",
      failure: "network",
      detail: "PRIVATE",
      attempt: 1,
      ...more,
    });
    await peer.next((e) => e.type === "invocation.report-ack" && e.messageId === messageId);
  };
  const mcp = async (name: string) => {
    const client = new Client({ name: "fixture", version: "1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL("http://127.0.0.1:" + port + "/mcp"), {
        requestInit: {
          headers: {
            Authorization: "Bearer " + token,
            "X-Hive-Room": roomId,
            "X-Hive-Agent-Name": name,
          },
        },
      }) as unknown as Transport,
    );
    closers.push(() => client.close());
    return async (tool: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name: tool, arguments: args });
      expect(result.isError).not.toBe(true);
      return result.structuredContent;
    };
  };
  return {
    db,
    app,
    owner,
    agent,
    connect,
    task,
    outcome,
    mcp,
    advance: () => {
      now += LIMITS.invocationStaleMs + 60_000;
    },
  };
}

describe("automatic failover over WebSocket", () => {
  it.each([
    "topic",
    "later task",
    "dismissed",
    "stale",
    "untagged",
    "terminal",
    "finished",
    "clear",
    "permanent",
  ])("restores the same timed-out attempt with its pending effect (%s)", async (mode) => {
    const { db, agent, owner, task, outcome } = await setup();
    const worker = await agent("worker", "codex");
    const { id, messageId, createdAt } = await task(worker, "worker");
    await outcome(worker, messageId, { status: mode === "terminal" ? "completed" : "uncertain" });
    if (mode !== "terminal") {
      if (mode === "dismissed") owner.send({ type: "invocation.dismiss", invocationIds: [id] });
      else {
        // 自动收起只认创建时间严格晚于原任务的消息。
        await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(Date.parse(createdAt)));
        if (mode === "later task") {
          const next = await task(worker, "worker");
          await outcome(worker, next.messageId, { status: "completed" });
        } else owner.send({ type: "topic.start" });
      }
      await owner.next(
        (e) =>
          e.type === "invocation.updated" &&
          e.invocation.id === id &&
          e.invocation.resolution?.kind === (mode === "dismissed" ? "dismissed" : "superseded"),
      );
      expect(db.getInvocation(id)?.finishedAt).toBeUndefined();
    }
    if (mode === "finished") db.updateInvocation(id, { finishedAt: new Date().toISOString() });
    if (mode === "clear") db.updateInvocation(id, { pendingSideEffect: true });
    if (mode === "permanent") db.updateInvocation(id, { irreversibleSideEffect: true });
    const before = db.getInvocation(id);
    const writes = vi.spyOn(db, "updateInvocation");
    const running = { type: "invocation.report", messageId, status: "running", attempt: 1 };
    const sideEffectId = randomUUID();
    worker.send({
      ...running,
      attempt: mode === "untagged" ? undefined : mode === "stale" ? 2 : 1,
      pendingSideEffect: mode !== "clear",
      sideEffectId,
    });
    // 以同一条 WS 的过期终态回执作分界，确认上一帧已处理，不靠延时判断没有回执。
    worker.send({ ...running, status: "completed", attempt: 99 });
    await worker.next((e) => e.type === "invocation.report-ack" && e.attempt === 99);
    const acknowledged = worker.events.some(
      (e) => e.type === "invocation.report-ack" && e.sideEffectId === sideEffectId,
    );
    const patches = writes.mock.calls.filter(([key]) => key === id).map(([, patch]) => patch);
    writes.mockRestore();
    if (["dismissed", "stale", "untagged", "terminal", "finished"].includes(mode)) {
      expect(acknowledged).toBe(false);
      expect(db.getInvocation(id)).toEqual(before);
      return;
    }
    expect(acknowledged).toBe(mode !== "clear");
    expect(db.getInvocation(id)).toMatchObject({ status: "running", pendingSideEffect: true });
    expect(db.getInvocation(id)?.resolution).toBeUndefined();
    if (mode !== "clear")
      expect(patches).toEqual([
        expect.objectContaining({ status: "running", pendingSideEffect: true }),
      ]);
    await owner.next(
      (e) =>
        e.type === "invocation.updated" &&
        e.invocation.id === id &&
        e.invocation.status === "running" &&
        !!e.invocation.pendingSideEffect,
    );
    worker.send({ ...running, pendingSideEffect: false, progress: "verified read" });
    await owner.next(
      (e) =>
        e.type === "invocation.updated" &&
        e.invocation.id === id &&
        e.invocation.progress === "verified read",
    );
    expect(db.getInvocation(id)?.pendingSideEffect).toBeUndefined();
    expect(!!db.getInvocation(id)?.irreversibleSideEffect).toBe(mode === "permanent");
  });

  it.each(["pending", "corrected", "permanent", "completed"])(
    "persists %s side effects before acknowledging the exact attempt",
    async (mode) => {
      const { db, agent, owner, task, outcome } = await setup();
      const worker = await agent("worker", "codex");
      const backup = await agent("backup", "claude");
      const { id, messageId } = await task(worker, "worker");
      const running = { type: "invocation.report", status: "running", attempt: 1, messageId };
      const sideEffectId = randomUUID();
      worker.send({ ...running, pendingSideEffect: true, sideEffectId });
      const receipt = await worker.next((e) => e.type === "invocation.report-ack");
      expect(receipt).toEqual({
        type: "invocation.report-ack",
        attempt: 1,
        messageId,
        sideEffectId,
      });
      expect(db.getInvocation(id)?.pendingSideEffect).toBe(true);
      expect(db.getInvocation(id)?.irreversibleSideEffect).toBeUndefined();
      worker.send({ ...running, attempt: 2, pendingSideEffect: false, sideEffectId: randomUUID() });
      worker.send({ ...running, sideEffectId: randomUUID() });
      if (mode === "permanent") worker.send({ ...running, irreversibleSideEffect: true });
      if (mode === "corrected" || mode === "permanent")
        worker.send({ ...running, irreversibleSideEffect: false, pendingSideEffect: false });
      await outcome(
        worker,
        messageId,
        mode === "completed" ? { status: "completed" } : { status: "uncertain", settled: true },
      );
      const result = db.getInvocation(id)!;
      expect(!!result.pendingSideEffect).toBe(mode === "pending");
      expect(!!result.irreversibleSideEffect).toBe(mode === "permanent");
      expect(!!result.failoverTo).toBe(mode === "corrected");
      if (mode === "corrected") expect((await nextTask(backup)).message.id).toBe(messageId);
      expect(owner.events.some((e) => e.type === "invocation.report-ack")).toBe(false);
      expect(worker.events.some((e) => e.type === "invocation.report-ack" && e.sideEffectId)).toBe(
        false,
      );
    },
  );
  it("ordinary agent → lead → different provider; deduplicates reports and stops at two", async () => {
    const { db, agent, owner, task, outcome, connect } = await setup();
    const worker = await agent("worker", "codex");
    const lead = await agent("lead", "claude");
    const backup = await agent("backup", "copilot", "workspace");
    await agent("fourth", "claude", "read-only", []);
    await connect("unmanaged", "claude", false);
    db.updateRoom(roomId, { leadAgent: "lead" });
    const sessionId = db.createSession(roomId, "review");
    const original = await task(worker, "worker", sessionId);
    const { messageId } = original;
    worker.send({
      type: "invocation.trace",
      messageId,
      steps: [
        {
          id: "cmd",
          kind: "tool",
          tool: "command",
          summary: "PRIVATE",
          status: "ok",
          startedAt: new Date().toISOString(),
        },
        {
          id: "wr",
          kind: "tool",
          tool: "write",
          summary: "PRIVATE",
          status: "ok",
          startedAt: new Date().toISOString(),
        },
      ],
    });
    await Promise.all(Array.from({ length: 6 }, () => outcome(worker, messageId)));
    const first = await nextTask(lead);
    expect(serverEventSchema.safeParse(first).success).toBe(true);
    expect(first).toMatchObject({
      message: { id: messageId, sessionId, senderName: "owner" },
      failover: {
        from: "worker",
        reason: "网络异常",
        hop: 1,
        steps: "命令完成、写入完成",
        workspace,
        branch: "main",
        access: "read-only",
      },
    });
    expect(JSON.stringify(first)).not.toContain("PRIVATE");
    expect(db.getInvocation(original.id)?.resolution?.noteText?.key).toBe("notice.failover");
    expect(db.invocationsForMessage(messageId)).toHaveLength(2);
    expect(lead.events.filter((e) => e.type === "agent.mentioned")).toHaveLength(0);
    const notice = await owner.next(
      (e) => e.type === "message.created" && e.message.kind === "notice",
    );
    expect(notice).toMatchObject({
      message: { sessionId, mentions: [], content: expect.stringContaining("1/2") },
    });
    expect(JSON.stringify(notice)).not.toContain(workspace);
    expect(JSON.stringify((await connect("viewer")).snapshot.invocations)).not.toContain(workspace);
    await outcome(lead, messageId, { failure: "quota" });
    expect(await nextTask(backup)).toMatchObject({
      message: { id: messageId, sessionId },
      failover: { hop: 2, from: "lead", workspace, branch: "main", access: "read-only" },
    });
    await agent("free", "codex", "workspace");
    await outcome(backup, messageId, { failure: "auth" });
    expect(db.invocationsForMessage(messageId)).toHaveLength(3);
    expect(
      db
        .invocationsForMessage(messageId)
        .filter((item) => !item.resolution)
        .map((item) => item.agentName),
    ).toEqual(["backup"]);
    expect(db.getRecentMessages(roomId, 20).filter((m) => m.kind === "notice")).toHaveLength(2);
    expect(db.findParticipant(roomId, "lead")?.username).toBe("lead");
  });

  it.each(["binding", "legacy", "changed room", "missing path"] as const)(
    "does not replay an unverifiable source (%s)",
    async (kind) => {
      const { agent, task, outcome, db } = await setup();
      if (kind === "missing path")
        db.updateRoom(roomId, { workspace: join(tmpdir(), randomUUID()) });
      const source = await agent(
        "worker",
        "codex",
        "workspace",
        kind === "legacy" ? [] : undefined,
      );
      const next = await agent("backup", "claude", "full");
      const original = await task(source, "worker");
      if (kind === "binding") {
        const sql = db.connection();
        sql
          .prepare("INSERT INTO managed_worktrees VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run("tree", "repo", "worker", "slug", "task-dir", "feat/work", "{}");
        sql.prepare("INSERT INTO managed_worktree_bindings VALUES (?, ?)").run(original.id, "tree");
      }
      if (kind === "changed room") db.updateRoom(roomId, { workspace: tmpdir() });
      if (kind === "legacy")
        source.send({
          type: "invocation.trace",
          messageId: original.messageId,
          steps: [
            {
              id: "old",
              kind: "tool",
              tool: "command",
              summary: "git push origin main",
              status: "ok",
              startedAt: new Date().toISOString(),
            },
          ],
        });
      await outcome(source, original.messageId, { failure: "quota" });
      expect(db.invocationsForMessage(original.messageId)).toHaveLength(1);
      expect(db.getInvocation(original.id)?.resolution).toBeUndefined();
      expect(next.events.some((e) => e.type === "agent.mentioned")).toBe(false);
    },
  );

  it.each(["workspace", "read-only"] as const)(
    "pins a %s handoff to the verified room directory, regardless of previous focus",
    async (access) => {
      const { agent, task, outcome, db, app } = await setup();
      db.updateRoom(roomId, { workspace });
      const source = await agent("source", "codex", access);
      const backup = await agent("backup", "claude", "full");
      const sql = db.connection();
      sql
        .prepare("INSERT INTO managed_worktree_focus VALUES (?,?,?)")
        .run(roomId, "backup", "old-tree");
      const original = await task(source, "source");
      await outcome(source, original.messageId);
      const next = await nextTask(backup);
      expect(next.failover?.workspace).toBe(workspace);
      const lookup = () =>
        app.inject({
          method: "POST",
          url: "/api/agent/worktree",
          headers: {
            authorization: "Bearer " + token,
            "X-Hive-Room": roomId,
            "X-Hive-Agent-Name": "backup",
          },
          payload: { messageIds: [original.messageId] },
        });
      const selection = await lookup();
      expect(selection.statusCode, selection.body).toBe(200);
      expect(selection.json().worktrees).toEqual({ [original.messageId]: null });
      expect(
        sql
          .prepare("SELECT worktree_id FROM managed_worktree_focus WHERE agent_name='backup'")
          .pluck()
          .get(),
      ).toBe("old-tree");
      expect(
        sql
          .prepare("SELECT 1 FROM managed_worktree_bindings WHERE invocation_id=?")
          .get(next.laneKey),
      ).toBeUndefined();
      db.updateRoom(roomId, { workspace: tmpdir() });
      expect((await lookup()).statusCode).toBe(409);
    },
  );

  it.each(["running", undefined])(
    "holds an unfinished tool even if its Bridge omits the terminal flag (%s)",
    async (status) => {
      const { agent, db, task, outcome } = await setup();
      const worker = await agent("source", "codex");
      await agent("backup", "claude");
      const { messageId } = await task(worker, "source");
      worker.send({
        type: "invocation.trace",
        messageId,
        steps: [
          {
            id: "incomplete",
            kind: "tool",
            tool: "read",
            summary: "filename",
            startedAt: new Date().toISOString(),
            ...(status ? { status } : {}),
          },
        ],
      });
      await outcome(worker, messageId);
      expect(db.invocationsForMessage(messageId)).toMatchObject([
        { status: "failed", irreversibleSideEffect: true },
      ]);
    },
  );

  it("asks an online unacknowledged process to stop without starting another agent", async () => {
    const { agent, owner, db, advance } = await setup(true, 4242);
    const source = await agent("source", "codex");
    const standby = await agent("standby", "claude");
    owner.send({ type: "message.send", content: "@source check", clientMessageId: randomUUID() });
    const { message } = await nextTask(source);
    advance();
    expect((await nextTask(source)).message.id).toBe(message.id);
    advance();
    await source.next((e) => e.type === "agent.cancel" && e.messageId === message.id);
    const entries = db.invocationsForMessage(message.id);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      status: "timed_out",
      detailText: { key: "invocation.unacknowledged" },
    });
    expect(entries[0]?.resolution).toBeUndefined();
    expect(standby.events.some((e) => e.type === "agent.mentioned")).toBe(false);
  });

  it("retains uncertain external results through later success and topic changes until explicit dismissal", async () => {
    const { agent, owner, db, task, outcome } = await setup();
    const source = await agent("source", "codex");
    const ids: string[] = [];
    for (const failure of ["network", "quota", "auth"]) {
      const original = await task(source, "source");
      ids.push(original.id);
      await outcome(source, original.messageId, {
        status: "uncertain",
        failure,
        irreversibleSideEffect: true,
      });
    }
    const newer = await task(source, "source");
    await outcome(source, newer.messageId, { status: "completed" });
    await owner.next(
      (e) =>
        e.type === "invocation.updated" &&
        e.invocation.id === newer.id &&
        e.invocation.status === "completed",
    );
    db.createMessage(db.findParticipant(roomId, "owner")!, {
      clientMessageId: randomUUID(),
      content: "new",
      kind: "topic",
    });
    db.supersedeStaleInvocations(roomId);
    for (const id of ids) expect(db.getInvocation(id)?.resolution).toBeUndefined();
    expect(db.dismissInvocations(roomId, ids, "owner")).toHaveLength(3);
  });

  it("when lead fails, skips read-only, unmanaged and old Bridge, then falls back to idle same provider", async () => {
    const { agent, task, outcome, db, connect } = await setup();
    const lead = await agent("lead", "codex", "full");
    await agent("reader", "claude");
    await agent("legacy", "copilot", "workspace", []);
    await connect("manual", "copilot", false);
    const fallback = await agent("second", "codex", "workspace");
    db.updateRoom(roomId, { leadAgent: "lead" });
    const { messageId } = await task(lead, "lead");
    await outcome(lead, messageId, { failure: "model_unavailable" });
    expect(await nextTask(fallback)).toMatchObject({
      failover: { from: "lead", hop: 1, access: "full" },
    });
    await outcome(fallback, messageId, { failure: "billing" });
    expect(db.invocationsForMessage(messageId)).toHaveLength(2);
    expect(
      db.invocationsForMessage(messageId).find((i) => i.agentName === "second")?.resolution,
    ).toBeUndefined();
  });

  it("skips an entire degraded provider until another member succeeds", async () => {
    const { agent, task, outcome, db } = await setup();
    const one = await agent("one", "codex");
    const two = await agent("two", "codex");
    const standby = await agent("standby", "claude");
    const first = await task(one, "one");
    await outcome(one, first.messageId);
    expect((await nextTask(standby)).message.id).toBe(first.messageId);
    await outcome(standby, first.messageId, { status: "completed" });
    const second = await task(two, "two");
    await outcome(two, second.messageId);
    expect((await nextTask(standby)).message.id).toBe(second.messageId);
    await outcome(standby, second.messageId, { status: "completed" });
    db.updateRoom(roomId, { leadAgent: "one" });
    const blocked = await task(standby, "standby");
    await outcome(standby, blocked.messageId);
    expect(db.invocationsForMessage(blocked.messageId)).toHaveLength(1);
    const probe = await task(two, "two");
    await outcome(two, probe.messageId, { status: "completed" });
    const resumed = await task(standby, "standby");
    await outcome(standby, resumed.messageId);
    expect((await nextTask(one)).message.id).toBe(resumed.messageId);
  });

  it("retains a private handoff for the verified recipient on reconnect", async () => {
    const { agent, task, outcome, connect, db } = await setup();
    const source = await agent("source", "codex");
    const next = await agent("next", "claude");
    const { messageId } = await task(source, "source");
    await outcome(source, messageId, { status: "uncertain", settled: true });
    const first = await nextTask(next);
    next.socket.close();
    await next.waitClosed();
    await expect(connect("next", "claude", false)).rejects.toThrow("FAILOVER_REQUIRED");
    await expect(connect("next", "claude", true, [])).rejects.toThrow("FAILOVER_REQUIRED");
    const { snapshot } = await connect("next", "claude");
    expect(snapshot.invocations.find((i) => i.messageId === messageId)?.failover).toEqual(
      first.failover,
    );
    await outcome(source, messageId, { status: "completed" });
    expect(
      db.invocationsForMessage(messageId).find((item) => item.agentName === "source"),
    ).toMatchObject({ status: "timed_out", resolution: { kind: "superseded" } });
  });

  it("keeps human decisions, stop, recall, pending approval, uncertain execution and side effects out of automatic dispatch", async () => {
    const { agent, owner, task, outcome, db, mcp } = await setup();
    const worker = await agent("worker", "codex");
    const other = await agent("other", "claude");
    const invoke = await mcp("worker");
    for (const action of [
      "group",
      "earlier",
      "approval",
      "uncertain",
      "stop",
      "deferred",
      "question",
      "recall",
      "unsafe",
      "refused",
    ]) {
      const { id, messageId } = await task(worker, "worker");
      if (action === "earlier")
        worker.send({
          type: "invocation.report",
          status: "running",
          messageId,
          attempt: 1,
          irreversibleSideEffect: true,
        });
      if (action === "approval") {
        worker.send({
          type: "approval.request",
          messageId,
          requestId: randomUUID(),
          tool: "command",
          summary: "permission",
        });
        await owner.next(
          (e) => e.type === "message.created" && e.message.approval?.tool === "command",
        );
      }
      if (action === "stop") {
        owner.send({ type: "invocation.cancel", invocationId: id });
        await worker.next((e) => e.type === "agent.cancel" && e.messageId === messageId);
      }
      if (action === "question" || action === "deferred") {
        await invoke("hive_ask_human", { question: "Approve?", afterReply: action === "deferred" });
        expect(
          action === "deferred"
            ? !!db.deferredQuestion(db.getInvocation(id)!)
            : db.getInvocation(id)?.status === "waiting_human",
        ).toBe(true);
      }
      if (action === "recall") db.deleteMessage(db.findParticipant(roomId, "owner")!, messageId);
      await outcome(worker, messageId, {
        ...(action === "group" ? { irreversibleSideEffect: true } : {}),
        ...(action === "uncertain" ? { status: "uncertain", settled: false } : {}),
        ...(action === "unsafe" ? { detailText: { key: "bridge.unsafe" } } : {}),
        ...(action === "refused" ? { failure: "refused" } : {}),
      });
      expect(db.invocationsForMessage(messageId), action).toHaveLength(1);
      if (action === "group" || action === "earlier")
        expect(db.getInvocation(id)?.irreversibleSideEffect).toBe(true);
    }
    expect(other.events.some((e) => e.type === "agent.mentioned")).toBe(false);
  });

  it("keeps hive_invoke failure with its requester and sends a single receipt", async () => {
    const { agent, db, task, outcome, mcp } = await setup();
    const requester = await agent("requester", "codex");
    const worker = await agent("worker", "claude");
    await agent("idle", "copilot");
    await task(requester, "requester");
    const invoke = await mcp("requester");
    await invoke("hive_invoke", { agent: "worker", task: "investigate" });
    const child = await nextTask(worker);
    await outcome(worker, child.message.id, { failure: "quota" });
    expect((await nextTask(requester)).message.kind).toBe("receipt");
    expect(db.invocationsForMessage(child.message.id)).toHaveLength(1);
    expect(db.getRecentMessages(roomId, 20).filter((m) => m.kind === "receipt")).toHaveLength(1);
  });

  it.each([false, true])(
    "waits the stale grace period for a lost local queue (received %s)",
    async (received) => {
      const { agent, db, owner, advance } = await setup(true);
      const source = await agent("source", "codex");
      const standby = await agent("standby", "claude");
      owner.send({ type: "message.send", content: "@source check", clientMessageId: randomUUID() });
      const { message } = await nextTask(source);
      if (received) {
        source.send({
          type: "invocation.report",
          messageId: message.id,
          status: "received",
          attempt: 1,
        });
        await owner.next(
          (e) =>
            e.type === "invocation.updated" &&
            e.invocation.messageId === message.id &&
            !!e.invocation.receivedAt,
        );
      }
      source.socket.close();
      await source.waitClosed();
      await vi.waitFor(() => expect(db.findParticipant(roomId, "source")?.status).toBe("offline"));
      expect(db.invocationsForMessage(message.id)).toHaveLength(1);
      advance();
      expect(await nextTask(standby)).toMatchObject({
        message: { id: message.id },
        failover: { from: "source", hop: 1 },
      });
      expect(db.invocationsForMessage(message.id)).toHaveLength(2);
    },
  );

  it("hands off an offline stale task and leaves an online unconfirmed execution alone", async () => {
    const { agent, db, task, advance } = await setup(true);
    const source = await agent("source", "codex");
    const active = await agent("active", "claude");
    const standby = await agent("standby", "copilot");
    db.updateRoom(roomId, { leadAgent: "standby" });
    const lost = await task(source, "source");
    const live = await task(active, "active");
    source.socket.close();
    await source.waitClosed();
    await vi.waitFor(() => expect(db.getParticipant(lost.agentId)?.status).toBe("offline"));
    advance();
    expect((await nextTask(standby)).message.id).toBe(lost.messageId);
    expect(db.getInvocation(lost.id)?.resolution?.kind).toBe("superseded");
    expect(db.getInvocation(live.id)?.resolution).toBeUndefined();
    expect(db.invocationsForMessage(live.messageId)).toHaveLength(1);
  });
});

describe("provider window", () => {
  it("counts independent failures in the last three minutes and resets after success", () => {
    const health = new ProviderHealth();
    health.record("codex", "a", 0);
    health.record("codex", "a", 1);
    expect(health.degraded("codex", 1)).toBe(false);
    health.record("codex", "b", 180_000);
    expect(health.degraded("codex", 180_000)).toBe(false);
    health.record("codex", "c", 180_001);
    expect(health.degraded("codex", 360_000)).toBe(true);
    expect(health.degraded("other", 360_000)).toBe(false);
    expect(health.degraded("codex", 360_001)).toBe(false);
    health.record("codex", "d", 360_002);
    health.record("codex", "e", 360_003);
    health.record("codex", "f", 360_004, true);
    expect(health.degraded("codex", 360_004)).toBe(false);
    health.record("codex", "g", 360_005);
    expect(health.degraded("codex", 360_005)).toBe(false);
  });
});

function fixture(file = ":memory:") {
  const db = new HiveDatabase(file);
  closers.push(() => db.close());
  const roomId = "work";
  db.createRoom({ id: roomId });
  const owner = db.upsertParticipant({ roomId, username: "owner", type: "human" });
  const agents: LocalAgent[] = [];
  const guests = new Set<string>();
  const services = {
    local: () => agents,
    connected: () => true,
    guest: (member: { id: string }) => guests.has(member.id),
    clock: () => Date.now(),
    workspace: () => ({ workspace }),
  };
  const failover = new AgentFailover(db, services);
  function add(name: string, provider: LocalAgentProvider = "claude") {
    const config = db.createLocalAgent({
      name,
      provider,
      access: "read-only",
      cwd: null,
      model: null,
    });
    agents.push(
      localAgentSchema.parse({
        ...config,
        status: "running",
        pid: null,
        startedAt: null,
        lastExitCode: null,
        lastError: null,
        restarts: 0,
      }),
    );
    return db.upsertParticipant({
      roomId,
      username: name,
      type: "agent",
      provider,
      managedAgentId: config.id,
    });
  }
  const source = add("source", "codex");
  const fail = (sessionId?: string) => {
    const { message } = db.createMessage(owner, {
      content: "@source help",
      clientMessageId: randomUUID(),
      ...(sessionId ? { sessionId } : {}),
    });
    const { invocation } = db.createInvocation({ message, agent: source, status: "queued" });
    return db.updateInvocation(invocation.id, {
      status: "failed",
      failure: "quota",
      detail: "private",
    });
  };
  return { services, db, roomId, failover, fail, add, owner, source, agents, guests };
}

describe("durable handoff claims", () => {
  it("keeps pending effects across SQLite reopen, stale cleanup and a new failover claimant", () => {
    const folder = mkdtempSync(join(tmpdir(), "hive-pending-"));
    closers.push(() => rmSync(folder, { recursive: true, force: true }));
    const file = join(folder, "test.sqlite");
    const { db, services, roomId, fail, add } = fixture(file);
    add("idle");
    const old = fail();
    db.updateInvocation(old.id, { pendingSideEffect: true });
    const later = fail();
    db.updateInvocation(later.id, { status: "completed" });
    const reopened = new HiveDatabase(file);
    closers.push(() => reopened.close());
    const pending = reopened.getInvocation(old.id)!;
    expect(pending.pendingSideEffect).toBe(true);
    expect(pending.irreversibleSideEffect).toBeUndefined();
    expect(reopened.supersedeStaleInvocations(roomId)).toEqual([]);
    expect(new AgentFailover(reopened, services).claim(old, [])).toBeUndefined();
    expect(
      reopened.updateInvocation(old.id, { attempts: 2, status: "queued" }).pendingSideEffect,
    ).toBeUndefined();
  });

  it("commits the invocation, resolution and notice atomically for two database connections with the same failure", () => {
    const folder = mkdtempSync(join(tmpdir(), "hive-failover-"));
    closers.push(() => rmSync(folder, { recursive: true, force: true }));
    const file = join(folder, "test.sqlite");
    const { services, db, failover, fail, add, roomId } = fixture(file);
    const second = new HiveDatabase(file);
    closers.push(() => second.close());
    const peer = new AgentFailover(second, services);
    add("first");
    const failure = fail();
    const stale = second.getInvocation(failure.id)!;
    db.connection().exec(
      "CREATE TEMP TRIGGER abort_notice BEFORE INSERT ON messages WHEN NEW.kind='notice' BEGIN SELECT RAISE(ABORT, 'simulated failure'); END",
    );
    expect(() => failover.claim(failure, [])).toThrow("simulated failure");
    expect(second.invocationsForMessage(failure.messageId)).toHaveLength(1);
    expect(second.getInvocation(failure.id)?.resolution).toBeUndefined();
    db.connection().exec("DROP TRIGGER abort_notice");
    const first = failover.claim(failure, [])!;
    add("next", "copilot");
    expect(peer.claim(stale, [])).toBeUndefined();
    // 对端在转交之前已读到运行中，但写失败终态抢在本次提交之后，不能冲掉已转交状态。
    const late = second.updateInvocation(failure.id, { status: "failed", detail: "late" });
    expect(peer.claim(late, [])).toBeUndefined();
    expect(second.invocationsForMessage(failure.messageId)).toHaveLength(2);
    expect(second.getInvocation(failure.id)?.failoverTo).toBe(first.queued.id);
    const next = peer.claim(second.updateInvocation(first.queued.id, { status: "failed" }), [])!;
    expect(peer.handoff(next.queued)?.hop).toBe(2);
    add("extra", "agy");
    const afterRestart = new AgentFailover(db, services);
    expect(
      afterRestart.claim(db.updateInvocation(next.queued.id, { status: "failed" }), []),
    ).toBeUndefined();
    expect(second.getRecentMessages(roomId, 10).filter((m) => m.kind === "notice")).toHaveLength(2);
  });

  it.each([
    "guest",
    "relay",
    "archived room",
    "archived session",
    "dismissed",
    "obsolete attempt",
    "deleted",
    "side effect",
    "pending side effect",
    "still running",
  ] as const)("leaves %s alone even when candidates are online", (action) => {
    const { db, roomId, source, owner, guests, fail, add, failover, agents } = fixture();
    add("idle");
    const sessionId = db.createSession(roomId, "review");
    let event = fail(sessionId);
    if (action === "guest") guests.add(owner.id);
    if (action === "relay")
      db.recordRoomRelay({
        roomId,
        messageId: event.messageId,
        ownerId: owner.id,
        ownerName: owner.username,
        sourceRoomId: "other",
        sourceMessageId: "src",
        sourceInvocationId: "task",
        sourceOwnerId: "old",
      });
    if (action === "archived room") db.updateRoom(roomId, { archived: true });
    if (action === "archived session") db.archiveSession(roomId, sessionId, true);
    if (action === "dismissed") db.dismissInvocations(roomId, [event.id], owner.username);
    if (action === "obsolete attempt") event = { ...event, attempts: 2 };
    if (action === "deleted") db.deleteMessage(owner, event.messageId);
    if (action === "side effect") db.updateInvocation(event.id, { irreversibleSideEffect: true });
    if (action === "pending side effect")
      db.updateInvocation(event.id, { pendingSideEffect: true });
    if (action === "still running") {
      agents[0]!.pid = 123;
      db.setParticipantStatus(source.id, "offline");
      event = db.updateInvocation(event.id, {
        status: "timed_out",
        detail: { key: "invocation.stale", params: { minutes: 10 } },
      });
    }
    expect(failover.claim(event, [])).toBeUndefined();
    expect(db.invocationsForMessage(event.messageId)).toHaveLength(1);
  });

  it("will not use offline, blocked, hidden, guest, unverified, restarting or same-provider busy agents", () => {
    const { db, roomId, add, fail, guests, failover, agents } = fixture();
    const offline = add("offline");
    db.updateRoom(roomId, { leadAgent: "offline" });
    db.setParticipantStatus(offline.id, "offline");
    db.setRoomBlocked(add("blocked"), true);
    db.hideParticipant(add("hidden").id);
    guests.add(add("guest").id);
    db.upsertParticipant({ roomId, username: "remote", type: "agent", provider: "copilot" });
    add("no-readonly", "mcode");
    agents.at(-1)!.access = "full";
    add("restarting");
    agents.at(-1)!.accessPendingRestart = true;
    db.setParticipantStatus(add("busy", "codex").id, "busy");
    const event = fail();
    expect(failover.claim(event, [])).toBeUndefined();
    expect(db.getInvocation(event.id)?.resolution).toBeUndefined();
  });

  it("prefers a different provider over a same-provider lead, then idle, queue depth and recency", () => {
    const { db, roomId, add, fail, owner, failover } = fixture();
    const lead = add("lead", "codex");
    db.updateRoom(roomId, { leadAgent: lead.username });
    const busy = add("busy");
    const idle = add("idle");
    const recent = add("recent");
    db.setParticipantStatus(busy.id, "busy");
    db.connection()
      .prepare("UPDATE participants SET last_active_at = ? WHERE id = ?")
      .run("2099-01-01T00:00:00.000Z", recent.id);
    expect(failover.claim(fail(), [])?.agent.id).toBe(recent.id);
    expect(failover.claim(fail(), [])?.agent.id).toBe(idle.id);
    db.setParticipantStatus(idle.id, "busy");
    db.setParticipantStatus(recent.id, "busy");
    const { message } = db.createMessage(owner, { content: "more", clientMessageId: randomUUID() });
    db.createInvocation({ agent: recent, message, status: "queued" });
    expect(failover.claim(fail(), [])?.agent.id).toBe(busy.id);
  });
});
