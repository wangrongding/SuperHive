import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  chmod,
  cp,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  mkdir,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { LIMITS, PLUGIN_ACCEPT } from "../../protocol/src/index.js";
import { buildApp } from "../../../apps/server/src/app.js";
import type { HiveDatabase } from "../../../apps/server/src/database.js";
import { ImHub } from "../../../apps/server/src/im/im-hub.js";
import { MailHub } from "../../../apps/server/src/mail/mail-hub.js";
import { Peer } from "../../../apps/server/src/test-peer.js";
import { worktreeGit, WorktreeManager } from "../../../apps/server/src/worktrees.js";
import { AcpResponder, decideGuardedAcpPermission } from "./acp-responder.js";
import { AgentBridge } from "./bridge.js";
import { FAILOVER_FEATURE } from "./hive-protocol.js";
import { RoomClient } from "./room-client.js";
import { StateStore } from "./state-store.js";
import { AgentUpstreamError, type AgentResponder, type AgentAccessMode } from "./responder.js";
import { resolveTaskWorkspace, resolveTaskWorkspaces } from "./task-workspace.js";

const roomId = "general";
const token = "test-failover";
vi.setConfig({ testTimeout: 20_000 });
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
  vi.restoreAllMocks();
});

// 真正经过本机 WS、HTTP MCP、任务目录选择和数据库。所有运行时、邮箱、IM 端都只用夹具。
async function start({ plugins = false, sweep = false, linked = false, persistent = false } = {}) {
  let now = Date.now();
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "hive-handoff-")));
  cleanup.push(() => rm(dir, { recursive: true, force: true, maxRetries: 4 }));
  const repo = path.join(dir, "room with spaces");
  const cwd = linked ? path.join(dir, "linked checkout") : repo;
  await mkdir(repo);
  // 接力需要能解析到真实提交的分支，只有 HEAD 的空目录不能证明仓库可用。
  const git = async (...args: string[]) => {
    const result = await worktreeGit(repo, args);
    expect(result.code, result.stderr).toBe(0);
  };
  await git("init", "-b", "main");
  if (linked) {
    // Git 可在没有对象文件时合成空树，缺根树的用例必须用非空提交。
    await writeFile(path.join(repo, "fixture.txt"), "tracked\n");
    await git("add", "fixture.txt");
  }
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
  if (linked) await git("worktree", "add", "-b", "feat/linked", cwd);
  const ids = new Map<string, string>();
  const pluginDir = path.join(dir, "plugins");
  if (plugins)
    await cp(
      path.resolve(import.meta.dirname, "../../../examples/plugins/testing"),
      path.join(pluginDir, "testing"),
      { recursive: true },
    );
  const app = await buildApp({
    token,
    databasePath: persistent ? path.join(dir, "fixture.sqlite") : ":memory:",
    staticDir: path.join(dir, "none"),
    attachmentsDir: path.join(dir, "attachments"),
    incidentRepo: false,
    ...(sweep ? { now: () => now, invocationSweepMs: 20 } : {}),
    mail: {},
    ...(plugins ? { plugins: { dir: pluginDir, hostVersion: "0.9.10" } } : {}),
    localAgents: {
      cli: { command: "node", args: ["fixture.js"] },
      serverUrl: "http://127.0.0.1:0",
      probe: async () => ({ installed: true, version: null }),
      spawn: (_command, args, options) => {
        ids.set(
          args.find((a) => a.startsWith("--name="))!.slice(7),
          options.env.HIVE_AGENT_LAUNCH_ID!,
        );
        let exit: (code: number) => void;
        return {
          pid: sweep ? 9_000_000 + ids.size : undefined,
          onOutput() {},
          onExit(cb) {
            exit = cb;
          },
          kill() {
            exit(0);
          },
        };
      },
    },
  });
  const serverUrl = await app.listen({ host: "127.0.0.1", port: 0 });
  cleanup.push(() => app.close());
  const { hiveDatabase: db, localSecret } = app as unknown as {
    hiveDatabase: HiveDatabase;
    localSecret: string;
  };
  db.updateRoom(roomId, { workspace: cwd });
  const session = (
    await app.inject({ url: "/api/local/session", headers: { "x-hive-owner": localSecret } })
  ).json();
  const headers = { "x-hive-owner": session.ownerToken, accept: PLUGIN_ACCEPT };
  if (plugins) {
    const { rooms, plugins: list } = (
      await app.inject({ url: "/api/local/plugins", headers })
    ).json();
    const { revision, approvalVersion } = list.find((p: { id: string }) => p.id === "testing");
    const createdAt = rooms.find((r: { id: string }) => r.id === roomId).createdAt;
    const grant = await app.inject({
      url: "/api/local/plugins/testing/grant",
      method: "POST",
      headers,
      payload: {
        revision,
        approvalVersion,
        previous: null,
        rooms: [
          {
            roomId,
            createdAt,
            pin: true,
            owner: ["read", "create", "update", "delete"],
            agent: ["read", "create", "update"],
            guest: [],
            guestAgent: [],
          },
        ],
      },
    });
    expect(grant.statusCode, grant.body).toBe(200);
  }
  const owner = await Peer.connect(serverUrl.replace("http:", "ws:") + "/ws");
  cleanup.push(() => owner.socket.close());
  owner.send({
    type: "participant.join",
    participantType: "human",
    username: "owner",
    roomId,
    token,
  });
  await owner.next((e) => e.type === "room.snapshot");
  const send = async (name: string, content: string, sessionId?: string) => {
    const clientMessageId = randomUUID();
    owner.send({
      type: "message.send",
      clientMessageId,
      content: name ? "@" + name + " " + content : content,
      ...(sessionId ? { sessionId } : {}),
    });
    const sent = await owner.next(
      (e) => e.type === "message.created" && e.message.clientMessageId === clientMessageId,
    );
    if (sent.type !== "message.created") throw new Error("Missing task");
    return sent.message.id;
  };
  const mcp = async (name: string, scope = "main") => {
    const client = new Client({ name: "test", version: "1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(serverUrl + "/mcp"), {
        requestInit: {
          headers: {
            authorization: "Bearer " + token,
            "X-Hive-Room": roomId,
            "X-Hive-Agent-Name": name,
            "X-Hive-Session": scope,
          },
        },
      }) as unknown as Transport,
    );
    cleanup.push(() => client.close());
    return (tool: string, args: Record<string, unknown> = {}) =>
      client.callTool({ name: tool, arguments: args });
  };
  const agent = async (
    username: string,
    access: AgentAccessMode,
    reply: AgentResponder["reply"],
    mode?: "delay" | "legacy" | "unacknowledged" | "openclaw" | "noFactory" | "acp",
  ) => {
    const provider =
      mode === "acp"
        ? "opencode"
        : username === "source"
          ? "codex"
          : mode === "openclaw"
            ? "openclaw"
            : "claude";
    const result = await app.inject({
      url: "/api/local/agents",
      method: "POST",
      headers,
      payload: {
        name: username,
        access,
        provider,
        ...(access === "read-only" ? {} : { cwd }),
      },
    });
    expect(result.statusCode, result.body).toBe(201);
    await vi.waitFor(() => expect(ids.has(username)).toBe(true));
    const identity = { roomId, serverUrl, username, provider, access, token };
    const store = new StateStore(dir, identity);
    const sessions: { cwd: string; mode: AgentAccessMode | undefined }[] = [];
    const close = vi.fn(async () => {});
    const createResponder = (directory: string, _scope: string, mode?: AgentAccessMode) => {
      sessions.push({ cwd: directory, mode });
      return { reply, close };
    };
    const delayed: (() => void)[] = [];
    const mentions = vi.fn();
    const cancels = vi.fn();
    let delivered = 0;
    const bridge = new AgentBridge(
      {
        ...identity,
        persona: "",
        cwd,
        roomWorkspace: cwd,
        localLaunchId: ids.get(username)!,
        ...(mode !== "noFactory" ? { createResponder } : {}),
        tuning: { batchWindowMs: 2, networkRetryDelaysMs: [15, 30] },
        ...(access === "read-only"
          ? {}
          : {
              taskWorkspace: {
                resolve: (id) => resolveTaskWorkspace(identity, id),
                resolveMany: async (messageIds, sink, options) => {
                  // 退避已经结束、候选仍在排队，等选目录时才放行前一轮收到的首个标记。
                  if (delayed.length) {
                    delivered++;
                    delayed.splice(0).forEach((fn) => fn());
                  }
                  return resolveTaskWorkspaces(identity, messageIds, undefined, sink, options);
                },
                responder: () => ({ reply }),
              },
            }),
      },
      store,
      { reply },
      () => {},
      (options, handlers) =>
        new RoomClient(
          mode === "legacy"
            ? {
                ...options,
                features: (options.features ?? []).filter((f) => f !== FAILOVER_FEATURE),
              }
            : options,
          {
            ...handlers,
            ...(mode === "unacknowledged" ? { onMention: mentions, onCancel: cancels } : {}),
            ...(mode === "delay"
              ? {
                  onSideEffect: (item) => {
                    if (delivered) handlers.onSideEffect?.(item);
                    else delayed.push(() => handlers.onSideEffect?.(item));
                  },
                }
              : {}),
          },
        ),
    );
    await bridge.start();
    cleanup.push(() => bridge.stop());
    await vi.waitFor(() =>
      expect(db.findParticipant(roomId, username)?.managedRevision).toBeTruthy(),
    );
    const terminal = async () =>
      (
        await app.inject({
          headers,
          url: "/api/local/agents/" + result.json().agent.id + "/session?roomId=general",
        })
      ).json().command;
    return { sessions, close, terminal, store, mentions, cancels, delivered: () => delivered };
  };
  return {
    db,
    agent,
    mcp,
    send,
    owner,
    cwd,
    repo,
    serverUrl,
    advance: () => {
      now += LIMITS.invocationStaleMs + 60_000;
    },
    resetClock: () => {
      now = Date.now();
    },
  };
}

describe("AgentBridge and Server failover", () => {
  const permissions = (["full", "workspace"] as const).flatMap((access) =>
    [true, false].flatMap((anonymous) => [
      { access, anonymous, offline: true, mode: "permission", titleOnly: false },
      { access, anonymous, offline: true, mode: "denied", titleOnly: false },
      { access, anonymous, offline: false, mode: "denied", titleOnly: false },
      { access, anonymous, offline: true, mode: "permission", titleOnly: true },
      { access, anonymous, offline: true, mode: "denied", titleOnly: true },
      { access, anonymous, offline: false, mode: "denied", titleOnly: true },
    ]),
  );
  const title = { access: "full" as const, anonymous: false, offline: false, titleOnly: true };
  it.each([
    ...["immediate", "completed-denied", "saved"].map((mode) => ({
      ...title,
      mode,
      resume: false,
    })),
    ...permissions.map((scenario) => ({ ...scenario, resume: false })),
    ...["online", "reconnect"].flatMap((resume) =>
      ["immediate", "completed-denied"].map((mode) => ({ ...title, mode, resume })),
    ),
  ])(
    "crash recovery $mode $access offline=$offline anonymous=$anonymous title=$titleOnly resume=$resume",
    async (scenario) => {
      const resuming = Boolean(scenario.resume);
      const { db, cwd, send, serverUrl, owner, advance, resetClock } = await start({
        persistent: true,
        sweep: resuming,
      });
      const identity = {
        serverUrl,
        roomId,
        token,
        username: "worker",
        provider: "opencode",
        access: scenario.access,
      };
      const stateDir = path.join(cwd, "state");
      const store = new StateStore(stateDir, identity);
      const run = (restart: boolean) =>
        promisify(execFile)(
          process.execPath,
          [
            "--import",
            "tsx",
            path.resolve(import.meta.dirname, "../test/failover-crash.mjs"),
            JSON.stringify({ ...scenario, cwd, identity, restart }),
          ],
          { cwd: path.resolve(import.meta.dirname, ".."), timeout: 15_000 },
        );
      const first = run(false);
      const checkpoint = (name: string) =>
        new Promise<void>((resolve) => {
          let output = "";
          first.child.stdout!.on("data", (data) => {
            output += data;
            if (output.includes(name + "\n")) resolve();
          });
        });
      let id: string;
      let result: string;
      try {
        await Promise.race([checkpoint("ready"), first]);
        const executing = resuming && checkpoint("executing");
        id = await send("worker", "check once");
        if (executing) {
          await Promise.race([executing, first]);
          advance();
          await owner.next(
            (e) =>
              e.type === "invocation.updated" &&
              e.invocation.messageId === id &&
              e.invocation.status === "timed_out",
          );
          resetClock();
          owner.send({ type: "topic.start" });
          await owner.next(
            (e) =>
              e.type === "invocation.updated" &&
              e.invocation.messageId === id &&
              e.invocation.resolution?.kind === "superseded",
          );
          first.child.stdin!.end("resume\n");
        }
        result = (await first).stdout.split("\n").at(-1)!;
      } finally {
        if (first.child.exitCode === null && first.child.signalCode === null) first.child.kill();
        await first.catch(() => undefined);
        if (scenario.mode.includes("denied")) await chmod(stateDir, 0o700);
      }
      const saved = await store.load();
      expect(saved?.inflight?.messageIds).toEqual([id]);
      const protectedOnDisk = !!(
        saved?.inflight?.pendingTool || saved?.inflight?.irreversibleSideEffect
      );
      const { mode, offline, anonymous, titleOnly } = scenario;
      const denied = mode === "denied" || mode === "completed-denied";
      const cancelled = offline && denied;
      await vi.waitFor(() => expect(db.findParticipant(roomId, "worker")?.status).toBe("offline"));
      const invocation = db.invocationsForMessage(id)[0]!;
      if (resuming) {
        expect(invocation.status).toBe("running");
        expect(invocation.resolution).toBeUndefined();
      }
      if (!cancelled || result.startsWith("selected")) {
        expect((await run(true)).stdout).toBe("protected");
        expect(db.invocationsForMessage(id)).toMatchObject([{ status: "timed_out" }]);
      }
      if (mode === "immediate") expect(result).toBe("exited");
      else if (mode === "completed-denied") expect(result).toBe("EACCES");
      else if (mode === "saved") expect(result).toBe("saved");
      else expect(result).toBe((cancelled ? "cancelled" : "selected") + (denied ? "/EACCES" : ""));
      expect(protectedOnDisk).toBe(!denied && mode !== "immediate");
      if (!offline) {
        if (titleOnly && !anonymous) expect(invocation.pendingSideEffect).toBe(true);
        else expect(invocation.irreversibleSideEffect).toBe(true);
      }
      expect(JSON.stringify([saved, owner.events, db.invocationsForMessage(id)])).not.toMatch(
        /input-only-marker|irreversibleCommand|pendingTitles|confirmSideEffect/,
      );
    },
    40_000,
  );

  it.each(["finished", "NO_REPLY"])(
    "retires a pending title on normal completion (%s)",
    async (text) => {
      const { agent, send, db, owner } = await start();
      const backup = vi.fn(async () => ({ text: "done" }));
      await agent("backup", "full", backup);
      let calls = 0;
      const { store } = await agent("source", "full", async (input) => {
        if (++calls > 1) throw new AgentUpstreamError("connection dropped", "thread", "network");
        input.onTrace?.({
          kind: "tool",
          tool: "command",
          id: "title",
          status: "ok",
          summary: "Search deploy history",
          irreversibleCommand: "title",
          startedAt: new Date().toISOString(),
        });
        return { text };
      });
      const first = await send("source", "finish the first turn");
      await owner.next(
        (e) =>
          e.type === "invocation.updated" &&
          e.invocation.messageId === first &&
          !!e.invocation.pendingSideEffect,
      );
      await vi.waitFor(() => expect(db.invocationsForMessage(first)[0]?.status).toBe("completed"));
      expect(db.invocationsForMessage(first)[0]?.pendingSideEffect).toBeUndefined();
      expect((await store.load())?.inflight).toBeUndefined();
      const next = await send("source", "different task");
      await vi.waitFor(
        () => expect(db.invocationsForMessage(next).at(-1)?.status).toBe("completed"),
        { timeout: 4000 },
      );
      expect(calls).toBe(4);
      expect(backup).toHaveBeenCalledOnce();
    },
  );

  it.each([
    "hive_room_post",
    "hive_message_send",
    "hive_schedule_create",
    "hive_session_create",
    "hive_room_create",
    "hive_plugin_write",
    "hive_todo_add",
    "hive_board_update",
  ])("protects a committed %s even when the provider reports no trace", async (tool) => {
    const { db, agent, mcp, send } = await start({ plugins: tool === "hive_plugin_write" });
    const session = db.createSession(roomId, "target");
    const recipient = vi.fn(async () => ({ text: "NO_REPLY" }));
    await agent("backup", "full", recipient);
    const results: unknown[] = [];
    const source = vi.fn(async () => {
      const invoke = await mcp("source");
      const input = {
        hive_room_post: { session, content: "@backup process once" },
        hive_message_send: { content: "a public reply", clientMessageId: randomUUID() },
        hive_schedule_create: {
          task: "check once",
          runAt: new Date(Date.now() + 3600000).toISOString(),
        },
        hive_session_create: { title: "one new topic" },
        hive_room_create: { id: "one-room" },
        hive_plugin_write: {
          pluginId: "testing",
          resource: "issues",
          action: "report",
          clientMessageId: randomUUID(),
          input: { title: "issue" },
        },
        hive_todo_add: { title: "check once" },
        hive_board_update: { key: "one", slot: "ready", summary: "one change" },
      }[tool]!;
      results.push(await invoke(tool, input));
      throw new AgentUpstreamError("workspace routing discovery timed out", "thread", "network");
    });
    await agent("source", "workspace", async (input) =>
      input.prompt.includes("perform once") ? source() : { text: "NO_REPLY" },
    );
    const id = await send("source", "perform once");
    await vi.waitFor(
      () => expect(db.invocationsForMessage(id)[0]?.status).toMatch(/^(timed_out|failed)$/),
      { timeout: 5000 },
    );
    expect(results[0]).not.toMatchObject({ isError: true });
    expect(source).toHaveBeenCalledTimes(1);
    expect(db.invocationsForMessage(id)).toMatchObject([
      { status: "timed_out", irreversibleSideEffect: true },
    ]);
    if (tool === "hive_room_post")
      expect(
        db.getMessages(roomId, 0, 20, session).filter((m) => m.senderName === "source"),
      ).toHaveLength(1);
    else expect(recipient).not.toHaveBeenCalled();
    if (tool === "hive_schedule_create") expect(db.listSchedules(roomId)).toHaveLength(1);
  });

  it("keeps automatic continuation available for progress and read-only MCP calls", async () => {
    const { db, agent, mcp, send } = await start();
    let attempts = 0;
    const results: unknown[] = [];
    await agent("source", "workspace", async () => {
      if (++attempts > 1) return { text: "finished" };
      const invoke = await mcp("source");
      results.push(
        await invoke("hive_todo_list"),
        await invoke("hive_members_list"),
        await invoke("hive_message_send", { content: "checking", progress: true }),
      );
      throw new AgentUpstreamError("workspace routing discovery timed out", "thread", "network");
    });
    const id = await send("source", "check status");
    await vi.waitFor(() => expect(db.invocationsForMessage(id)[0]?.status).toBe("completed"), {
      timeout: 4000,
    });
    expect(attempts).toBe(2);
    expect(results).toHaveLength(3);
    for (const result of results) expect(result).not.toMatchObject({ isError: true });
    expect(db.invocationsForMessage(id)[0]?.irreversibleSideEffect).toBeUndefined();
  });

  it.each(["missing HEAD", "bad pointer", "invalid HEAD", "detached"] as const)(
    "keeps an unverified checkout with the owner (%s)",
    async (fault) => {
      const { db, agent, send, cwd } = await start();
      const git = path.join(cwd, ".git");
      if (fault === "bad pointer") {
        await rm(git, { recursive: true });
        await writeFile(git, "gitdir: absent\n");
      } else if (fault === "missing HEAD") await rm(path.join(git, "HEAD"));
      else if (fault === "detached") {
        const result = await worktreeGit(cwd, ["checkout", "--detach", "HEAD"]);
        expect(result.code, result.stderr).toBe(0);
      } else await writeFile(path.join(git, "HEAD"), "ref: refs/heads/invalid..name");
      const backup = vi.fn(async () => ({ text: "unexpected" }));
      await agent("backup", "full", backup);
      await agent("source", "workspace", async () => {
        throw new AgentUpstreamError("quota", "s", "quota");
      });
      const id = await send("source", "test");
      await vi.waitFor(() => expect(db.invocationsForMessage(id)[0]?.status).toBe("failed"));
      expect(db.invocationsForMessage(id)).toHaveLength(1);
      expect(backup).not.toHaveBeenCalled();
    },
  );

  it.each([
    "normal",
    "linked",
    "bad common",
    "missing objects",
    "late common",
    "late objects",
    "late ref",
    "missing tree",
    "late tree",
    "symbolic branch",
    "late symbolic branch",
  ])("verifies the Git repository on both sides of dispatch (%s)", async (scenario) => {
    const { db, agent, send, cwd, repo } = await start({ linked: scenario !== "normal" });
    const git = async (...args: string[]) => {
      const result = await worktreeGit(cwd, args);
      if (result.code !== 0) throw new Error(result.stderr);
      return result.stdout.trim();
    };
    const pointer = path.join(await git("rev-parse", "--absolute-git-dir"), "commondir");
    const common = scenario === "normal" ? "" : await readFile(pointer, "utf8");
    const objects = path.join(repo, ".git", "objects");
    const saved = path.join(repo, "saved-objects");
    const tree = await git("rev-parse", "HEAD^{tree}");
    const rootTree = path.join(objects, tree.slice(0, 2), tree.slice(2));
    const branch = "refs/heads/feat/linked";
    const redirect = () => git("symbolic-ref", branch, "refs/heads/main");
    const backup = vi.fn(async () => ({ text: "done" }));
    await agent("backup", "full", backup);
    await agent("source", "workspace", async () => {
      // 派发时坏、报告前恢复也不能接力。反方向则要求在失败出口重新核实。
      if (scenario === "bad common") await writeFile(pointer, common);
      if (scenario === "missing objects") await rename(saved, objects);
      if (scenario === "missing tree") await rename(saved, rootTree);
      if (scenario === "symbolic branch")
        await git("update-ref", "--no-deref", branch, "refs/heads/main");
      if (scenario === "late common") await writeFile(pointer, "absent\n");
      if (scenario === "late objects") await rename(objects, saved);
      if (scenario === "late ref") await git("update-ref", "-d", branch);
      if (scenario === "late tree") await rename(rootTree, saved);
      if (scenario === "late symbolic branch") await redirect();
      throw new AgentUpstreamError("quota", "s", "quota");
    });
    if (scenario === "bad common") await writeFile(pointer, "absent\n");
    if (scenario === "missing objects") await rename(objects, saved);
    if (scenario === "missing tree") await rename(rootTree, saved);
    if (scenario === "symbolic branch") await redirect();
    const id = await send("source", "verify checkout");
    await vi.waitFor(() => expect(db.invocationsForMessage(id)[0]?.failure).toBe("quota"), {
      timeout: 4000,
    });
    if (scenario === "normal" || scenario === "linked") {
      await vi.waitFor(() => expect(backup).toHaveBeenCalledTimes(1), { timeout: 4000 });
      expect(db.invocationsForMessage(id)).toHaveLength(2);
    } else {
      expect(db.invocationsForMessage(id)).toHaveLength(1);
      expect(db.invocationsForMessage(id)[0]?.resolution).toBeUndefined();
      expect(backup).not.toHaveBeenCalled();
    }
  });

  it.each(["main", "subsession", "interleaved"] as const)(
    "does not consume the normal cursor during a %s handoff",
    async (scenario) => {
      const { db, owner, agent, send, mcp } = await start();
      const sessionId = scenario === "subsession" ? db.createSession(roomId, "thread") : undefined;
      const calls: { thread?: string | undefined; prompt: string }[] = [];
      const backup = await agent("backup", "full", async (input) => {
        calls.push({ thread: input.threadId, prompt: input.prompt });
        if (calls.length === 2) {
          await send("", "late-context-453", sessionId);
          const invoke = await mcp("backup", sessionId ?? "main");
          const members = await invoke("hive_members_list");
          expect(JSON.stringify(members.content)).toContain("late-context-453");
          expect((await invoke("hive_room_read")).isError).not.toBe(true);
        }
        return { text: "noted", threadId: calls.length === 1 ? "before-topic" : "new-session" };
      });
      const done = async (name: string, content: string) => {
        const id = await send(name, content, sessionId);
        await vi.waitFor(
          () =>
            expect(db.invocationsForMessage(id).find((i) => i.agentName === "backup")?.status).toBe(
              "completed",
            ),
          { timeout: 4500 },
        );
        // 发出答复即可使服务端标记完成，本地游标稍后才随处理记录一起落盘。
        await vi.waitFor(async () =>
          expect((await backup.store.load())?.processedMessageIds).toContain(id),
        );
      };
      await done("backup", "start regular thread");
      const state = await backup.store.load();
      const actor = db.findParticipant(roomId, "backup")!;
      const before = db.getInboxCursor(actor.id, sessionId);
      expect(before).toBeGreaterThan(0);
      if (scenario !== "interleaved") {
        owner.send({ type: "topic.start", ...(sessionId ? { sessionId } : {}) });
        await owner.next(
          (e) =>
            e.type === "message.created" &&
            e.message.kind === "topic" &&
            e.message.sessionId === sessionId,
        );
      }
      await send("", "earlier-context-123", sessionId);
      await agent("source", "workspace", async () => {
        throw new AgentUpstreamError("quota", "s", "quota");
      });
      await done("source", "take over");
      const after = await backup.store.load();
      expect(db.getInboxCursor(actor.id, sessionId)).toBe(before);
      await done("backup", "continue the regular thread");
      expect(calls).toHaveLength(3);
      expect(calls[1]?.thread).toBeUndefined();
      expect(calls[2]?.thread).toBe(scenario === "interleaved" ? "before-topic" : undefined);
      expect(calls[2]?.prompt).toContain("earlier-context-123");
      expect(calls[2]?.prompt).toContain("late-context-453");
      expect(after?.roomSessionSeqs).toEqual(state?.roomSessionSeqs);
      expect(after?.lastProcessedSeq).toEqual(state?.lastProcessedSeq);
    },
  );

  it.each(["openclaw", "noFactory"] as const)(
    "uses a fresh runtime or declines (%s)",
    async (mode) => {
      const { db, agent, send, cwd } = await start();
      const reply = vi.fn(async () => ({ text: "done" }));
      const backup = await agent("backup", "full", reply, mode);
      await agent("source", "full", async () => {
        throw new AgentUpstreamError("quota", "s", "quota");
      });
      const id = await send("source", "take over");
      await vi.waitFor(() => expect(db.invocationsForMessage(id)[0]?.status).toBe("failed"));
      if (mode === "noFactory") {
        expect(db.invocationsForMessage(id)).toHaveLength(1);
        expect(reply).not.toHaveBeenCalled();
      } else {
        await vi.waitFor(() => expect(backup.close).toHaveBeenCalledTimes(1));
        expect(backup.sessions).toEqual([{ cwd, mode: "full" }]);
        expect(reply).toHaveBeenCalledTimes(1);
      }
    },
  );

  it.each(["main", "topic", "openclaw", "reuse"] as const)(
    "binds a handoff worktree to only its %s invocation",
    async (mode) => {
      const { db, cwd, agent, mcp, send } = await start({ plugins: true });
      const sessionId = mode === "topic" ? db.createSession(roomId, "work") : undefined;
      const scope = sessionId ?? "main";
      const manager = new WorktreeManager({ database: db, activeInvocations: () => [] });
      const runs: string[] = [];
      let rescue = "";
      const backup = await agent(
        "backup",
        "full",
        async (input) => {
          runs.push(input.instructions);
          if (runs.length === 2) {
            const invoke = await mcp("backup", scope);
            const result = await invoke("hive_worktree_create", { slug: "rescue" });
            rescue = (result.structuredContent as { worktree: { path: string } }).worktree.path;
          }
          return { text: "ok", threadId: "session-" + runs.length };
        },
        mode === "openclaw" ? mode : undefined,
      );
      const actor = db.findParticipant(roomId, "backup")!;
      if (mode === "reuse")
        await manager.create(cwd, actor, "owner", [randomUUID()], { slug: "rescue" }, scope);
      const { worktree: previous } = await manager.create(
        cwd,
        actor,
        "owner",
        [randomUUID()],
        { slug: "previous" },
        scope,
      );
      const complete = async (target: string, body: string) => {
        const id = await send(target, body, sessionId);
        await vi.waitFor(
          () =>
            expect(db.invocationsForMessage(id).find((i) => i.agentName === "backup")?.status).toBe(
              "completed",
            ),
          { timeout: 8000 },
        );
        return db.invocationsForMessage(id).find((i) => i.agentName === "backup")!.id;
      };
      await complete("backup", "first");
      await agent("source", "full", async () => {
        throw new AgentUpstreamError("quota", "s", "quota");
      });
      const transferred = await complete("source", "work in a new directory");
      const regular = await complete("backup", "regular task");
      expect(rescue).toContain("backup-rescue");
      expect(runs).toHaveLength(4);
      expect(runs[0]).toContain(previous.path);
      expect(runs[1]).toContain(cwd);
      expect(runs[2]).toContain(rescue);
      expect(runs[3]).toContain(previous.path);
      const lookup = db
        .connection()
        .prepare(
          "SELECT w.path FROM managed_worktree_bindings b JOIN managed_worktrees w ON w.id=b.worktree_id WHERE b.invocation_id=?",
        )
        .pluck();
      expect(lookup.get(transferred)).toBe(rescue);
      expect(lookup.get(regular)).toBe(previous.path);
      expect(backup.close).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["unacknowledged", "legacy"] as const)(
    "does not take over when the Bridge is %s",
    async (mode) => {
      const { db, agent, send, advance } = await start({ sweep: mode === "unacknowledged" });
      const backup = vi.fn(async () => ({ text: "unexpected" }));
      await agent("backup", "full", backup);
      const source = await agent(
        "source",
        "workspace",
        async () => {
          throw new AgentUpstreamError("quota", "s", "quota");
        },
        mode,
      );
      const id = await send("source", "check");
      if (mode === "unacknowledged") {
        await vi.waitFor(() => expect(source.mentions).toHaveBeenCalledTimes(1));
        advance();
        await vi.waitFor(() => expect(source.mentions).toHaveBeenCalledTimes(2));
        advance();
        await vi.waitFor(() => expect(source.cancels).toHaveBeenCalledTimes(1));
        expect(db.invocationsForMessage(id)).toMatchObject([
          { status: "timed_out", detailText: { key: "invocation.unacknowledged" } },
        ]);
      } else {
        await vi.waitFor(
          () =>
            expect(db.invocationsForMessage(id)).toMatchObject([
              { status: "failed", failure: "quota" },
            ]),
          { timeout: 3000 },
        );
      }
      expect(db.invocationsForMessage(id)[0]?.resolution).toBeUndefined();
      expect(backup).not.toHaveBeenCalled();
    },
  );

  it.each(["hive_message_send", "hive_message_send_reused", "hive_mail_send", "hive_mail_mark"])(
    "cancels a queued retry on a late %s acknowledgment",
    async (scenario) => {
      const reused = scenario === "hive_message_send_reused";
      const tool = reused ? "hive_message_send" : scenario;
      const clientMessageId = randomUUID();
      const { db, agent, mcp, send } = await start();
      vi.spyOn(ImHub.prototype, "checkGroupPost").mockImplementation(() => {});
      const post = vi.spyOn(ImHub.prototype, "postToGroups").mockResolvedValue([]);
      const mailbox = { address: "test@example.com", ownerName: "owner" } as ReturnType<
        MailHub["pick"]
      >;
      vi.spyOn(MailHub.prototype, "inRoom").mockReturnValue([mailbox]);
      vi.spyOn(MailHub.prototype, "unread").mockResolvedValue({
        unread: 72,
        upTo: 72,
        validity: "1",
      } as Awaited<ReturnType<MailHub["unread"]>>);
      const calls: unknown[] = [];
      const backup = vi.fn(async () => ({ text: "unexpected" }));
      await agent("backup", "full", backup);
      const source = await agent(
        "source",
        "workspace",
        async () => {
          const invoke = await mcp("source");
          calls.push(
            await invoke(
              tool,
              tool === "hive_message_send"
                ? {
                    content: "outbound",
                    toImGroup: true,
                    clientMessageId: reused ? clientMessageId : randomUUID(),
                  }
                : tool === "hive_mail_send"
                  ? { to: ["owner@example.com"], subject: "check", text: "fixture" }
                  : { all: true },
            ),
          );
          throw new AgentUpstreamError(
            "workspace routing discovery timed out",
            "thread",
            "network",
          );
        },
        "delay",
      );
      const id = await send("source", "handle external operation");
      await vi.waitFor(() => expect(db.invocationsForMessage(id)[0]?.status).toBe("timed_out"), {
        timeout: 4000,
      });
      expect(source.delivered()).toBe(1);
      expect(calls).toHaveLength(1);
      expect(calls[0]).not.toMatchObject({ isError: true });
      expect(post).toHaveBeenCalledTimes(tool === "hive_message_send" ? 1 : 0);
      const approvals = db.getRecentMessages(roomId, 20).filter((m) => m.approval?.tool === tool);
      expect(approvals.map((m) => m.parentMessageId)).toEqual(
        tool === "hive_message_send" ? [] : [id],
      );
      expect(db.invocationsForMessage(id)).toMatchObject([
        { irreversibleSideEffect: true, status: "timed_out" },
      ]);
      expect(backup).not.toHaveBeenCalled();
    },
  );

  const shell = { sessionUpdate: "tool_call", title: "Shell", kind: "execute" };
  const done = { sessionUpdate: "tool_call_update", status: "completed" };
  const comment = "gh pr comment 2 -b fixture";
  const announced = { sessionUpdate: "tool_call", title: comment };
  const rawInput = { command: "gh pr comment 3 -b input-only-marker" };
  const query = { command: ["gh", "pr", "list", "--search", "input-only-marker"] };
  const permission = { permission: { title: "Shell", kind: "execute", rawInput } };
  const display = { ...shell, title: "Search deploy history" };
  // JSON 序列化只省略工具编号，许可仍保留独立的 JSON-RPC 请求 id。
  const anonymous = { toolCallId: undefined };
  const grant = { permission: { ...permission.permission, ...anonymous } };
  const completed = { ...display, status: "completed" };
  const lateQuery = { sessionUpdate: "tool_call_update", rawInput: query };
  it.each([
    ["env", "/usr/bin/env bash -lc 'gh pr merge 1 --squash'", true],
    ["cd", "cd project && bash -lc 'gh pr merge 4 --squash'", true],
    ["nested", `bash -lc "sh -c 'gh pr comment 7 -b fixture'"`, true],
    ["view", "cd project && bash -lc 'gh pr view 4'", false],
    ["search", `env bash -lc 'gh pr list --search "deploy"'`, false],
    ["ACP late kind", [announced, { ...done, kind: "execute" }], true],
    ["ACP raw input", [{ ...shell, rawInput }, done], true],
    [
      "ACP late input",
      [shell, { ...done, rawInput: { command: "gh issue comment 4 -b input-only-marker" } }],
      true,
    ],
    ["ACP view", [{ ...shell, rawInput: { command: "gh pr view 5 --comments" } }, done], false],
    [
      "ACP renamed before kind",
      [
        announced,
        { sessionUpdate: "tool_call_update", title: "Shell" },
        { ...done, kind: "execute" },
      ],
      true,
    ],
    ["ACP permission", [shell, permission, done], true],
    ["ACP permission first", [permission, shell, done], true],
    ["ACP permission alone", [permission], true],
    ["ACP anonymous full", [grant], true, "full"],
    ["ACP anonymous workspace", [grant], true, "workspace"],
    ["ACP anonymous approved", [grant], true, "approve"],
    ["ACP anonymous permission title", [{ permission: { ...anonymous, title: comment } }], true],
    ["ACP anonymous completed", [{ ...completed, ...anonymous, rawInput }], true],
    ["ACP anonymous completed title", [{ ...announced, ...anonymous, status: "completed" }], true],
    ["ACP anonymous update", [{ ...done, ...anonymous, rawInput }], true],
    ["ACP anonymous write then read", [grant, { ...done, rawInput: query }], true],
    ["ACP anonymous query", [{ permission: { ...anonymous, rawInput: query } }], false],
    ["ACP anonymous completed query", [{ ...completed, ...anonymous, rawInput: query }], false],
    ["ACP anonymous denied", [grant], false, "decline"],
    ["ACP anonymous cancelled", [grant], false, "cancel"],
    [
      "ACP anonymous foreign session",
      [grant, { ...done, ...anonymous, rawInput }],
      false,
      "foreign",
    ],
    ["ACP completed without kind", [{ ...announced, status: "completed" }], true],
    ["ACP completed other", [{ ...announced, status: "completed", kind: "other" }], true],
    ["ACP completed update only", [{ ...done, title: comment }], true],
    ["ACP display title", [{ ...display, rawInput: query }, done], false],
    [
      "ACP late display title",
      [
        { ...shell, rawInput: query },
        { ...done, title: display.title },
      ],
      false,
    ],
    ["ACP late query", [display, { ...done, rawInput: query }], false],
    ["ACP completed then query", [completed, lateQuery], false],
    [
      "ACP completed then query permission",
      [completed, { permission: { rawInput: query } }],
      false,
    ],
    ["ACP completed title alone", [completed], true],
    ["ACP completed then write", [completed, { ...lateQuery, rawInput }], true],
    [
      "ACP confirmed write survives another title correction",
      [{ ...completed, toolCallId: "write", rawInput }, completed, lateQuery],
      true,
    ],
    ["ACP completed write then query", [{ ...completed, rawInput }, lateQuery], true],
    [
      "ACP query for another id",
      [completed, { ...done, toolCallId: "other", rawInput: query }],
      true,
    ],
    [
      "ACP two titles one query",
      [completed, { ...completed, toolCallId: "other" }, lateQuery],
      true,
    ],
    [
      "ACP two titles two queries",
      [
        completed,
        { ...completed, toolCallId: "other" },
        lateQuery,
        { ...lateQuery, toolCallId: "other" },
      ],
      false,
    ],
    ["ACP permission query", [{ permission: { rawInput: query } }, display, done], false],
    ["ACP query permission only", [{ permission: { rawInput: query } }], false],
    [
      "ACP unfinished query after permission",
      [
        { permission: { rawInput: query } },
        { sessionUpdate: "tool_call_update", status: "in_progress" },
      ],
      true,
    ],
    [
      "ACP write then query",
      [
        { ...shell, rawInput },
        { ...done, rawInput: query },
      ],
      true,
    ],
    ["ACP pending title", [announced], true],
    [
      "ACP late output",
      [
        { ...display, status: "completed", rawInput: query },
        { sessionUpdate: "tool_call_update", rawOutput: "done" },
      ],
      false,
    ],
    [
      "ACP search kind",
      [
        { sessionUpdate: "tool_call", title: display.title },
        { ...done, kind: "search" },
      ],
      false,
    ],
  ] as const)(
    "does not repeat external commands after a network failure (%s)",
    async (_scenario, command, write, mode = "full") => {
      const { db, agent, send, owner, cwd, serverUrl } = await start();
      const backup = vi.fn(async () => ({ text: "done" }));
      await agent("backup", "full", backup);
      let attempts = 0;
      const sent = vi.spyOn(WebSocket.prototype, "send");
      const states: string[] = [];
      const rpc: string[] = [];
      const blockedAtDisconnect: boolean[] = [];
      let blocked = false;
      const save = StateStore.prototype.save;
      vi.spyOn(StateStore.prototype, "save").mockImplementation(function (this: StateStore, state) {
        states.push(JSON.stringify(state));
        const current = state.inflight;
        if (current) blocked = Boolean(current.pendingTool || current.irreversibleSideEffect);
        return save.call(this, state);
      });
      const approvals: unknown[] = [];
      const ask = mode === "approve" || mode === "decline";
      const requestApproval = vi.fn(async () => mode === "approve");
      if (typeof command !== "string") {
        // 用实际 ACP 解析和 RPC 错误分类；只有线路另一端是替身，命令日志不执行。
        const access = ask || mode === "workspace" ? "workspace" : "full";
        const responder = new AcpResponder(
          {
            label: "Fixture",
            command: "test-agent",
            args: [],
            cwd,
            access,
            ...(ask ? { decidePermission: decideGuardedAcpPermission } : {}),
            ...(mode === "cancel" ? { decidePermission: () => "cancel" as const } : {}),
            hive: { roomId, serverUrl, token, username: "source" },
          },
          {
            createTransport: () => {
              let emit: (line: string) => void;
              let replied: (() => void) | undefined;
              return {
                onLine(listener) {
                  emit = listener;
                },
                onExit() {},
                kill() {},
                write(line) {
                  rpc.push(line);
                  const { id, method, result } = JSON.parse(line);
                  if (id === "permission") {
                    approvals.push(result.outcome);
                    replied?.();
                    return;
                  }
                  if (id === undefined) return;
                  queueMicrotask(() => {
                    if (method !== "session/prompt") {
                      const result =
                        method === "initialize"
                          ? { protocolVersion: 1, agentCapabilities: {} }
                          : { sessionId: "fixture" };
                      emit(JSON.stringify({ id, result }));
                      return;
                    }
                    attempts++;
                    const sessionId = mode === "foreign" ? "another-session" : "fixture";
                    const update = (data: object) =>
                      emit(
                        JSON.stringify({
                          method: "session/update",
                          params: { sessionId, update: { toolCallId: "tc", ...data } },
                        }),
                      );
                    const answered = command.some((event) => "permission" in event)
                      ? new Promise<void>((resolve) => (replied = resolve))
                      : Promise.resolve();
                    for (const event of command) {
                      if ("permission" in event)
                        emit(
                          JSON.stringify({
                            id: "permission",
                            method: "session/request_permission",
                            params: {
                              sessionId,
                              toolCall: { toolCallId: "tc", ...event.permission },
                              options: [
                                { kind: "allow_once", optionId: "yes" },
                                { kind: "reject_once", optionId: "no" },
                              ],
                            },
                          }),
                        );
                      else update(event);
                    }
                    // 等真实许可应答（包括异步审批和落盘），不以排队写入当作成功。
                    void answered.then(() => {
                      blockedAtDisconnect.push(blocked);
                      emit(
                        JSON.stringify({
                          id,
                          error: { code: -32000, message: "connection dropped" },
                        }),
                      );
                    });
                  });
                },
              };
            },
          },
        );
        cleanup.push(() => responder.close());
        await agent(
          "source",
          access,
          (input) => responder.reply(ask ? { ...input, requestApproval } : input),
          "acp",
        );
      } else {
        await agent("source", "full", async (input) => {
          attempts++;
          input.onTrace?.({
            id: "step",
            kind: "tool",
            tool: "command",
            summary: command,
            status: "ok",
            startedAt: new Date().toISOString(),
          });
          blockedAtDisconnect.push(blocked);
          throw new AgentUpstreamError("workspace routing discovery timed out", "retry", "network");
        });
      }
      const id = await send("source", "verify command handling");
      await vi.waitFor(
        () =>
          expect(db.invocationsForMessage(id).at(-1)?.status).toMatch(/^(timed_out|completed)$/),
        { timeout: 4000 },
      );
      expect(attempts).toBe(write ? 1 : 3);
      expect(backup).toHaveBeenCalledTimes(write ? 0 : 1);
      // 每轮断线前保存的在途记录也要能阻止崩溃重放，迟到的只读实参应清掉临时保护。
      expect(blockedAtDisconnect).toEqual(Array(attempts).fill(write));
      expect(requestApproval).toHaveBeenCalledTimes(ask ? attempts : 0);
      if (typeof command !== "string" && command.some((event) => "permission" in event)) {
        const expected =
          mode === "cancel" || mode === "foreign"
            ? { outcome: "cancelled" }
            : { outcome: "selected", optionId: mode === "decline" ? "no" : "yes" };
        expect(approvals).toEqual(Array(attempts).fill(expected));
      }
      expect(sent).toHaveBeenCalled();
      expect(states.length).toBeGreaterThan(0);
      expect(owner.events.some((event) => event.type === "invocation.updated")).toBe(true);
      for (const records of [
        sent.mock.calls.map(([data]) => String(data)),
        rpc,
        requestApproval.mock.calls,
        states,
        owner.events,
        db.invocationsForMessage(id),
        db.getRecentMessages(roomId, 20),
      ])
        expect(JSON.stringify(records)).not.toMatch(
          /input-only-marker|irreversibleCommand|onIrreversibleSideEffect|confirmSideEffect|pendingTitles/,
        );
      if (
        [
          "ACP completed then query",
          "ACP completed then query permission",
          "ACP two titles two queries",
          "ACP confirmed write survives another title correction",
        ].includes(_scenario)
      ) {
        const flags = sent.mock.calls
          .map(([data]) => JSON.parse(String(data)))
          .filter(
            (e) =>
              e.type === "invocation.report" &&
              e.messageId === id &&
              e.pendingSideEffect !== undefined,
          )
          .map((e) => e.pendingSideEffect);
        expect(flags).toEqual(Array.from({ length: attempts }, () => [true, false]).flat());
        expect(db.invocationsForMessage(id)[0]?.pendingSideEffect).toBeUndefined();
      }
      if (write)
        expect(db.invocationsForMessage(id)).toMatchObject([
          { irreversibleSideEffect: true, status: "timed_out" },
        ]);
      else expect(db.invocationsForMessage(id)).toHaveLength(2);
    },
  );

  it.each(["push", "pending", "search", "issue", "pr", "unknown", "read-pending"])(
    "handles a %s tool trace through retry and transfer",
    async (kind) => {
      const { db, agent, send } = await start();
      const backup = vi.fn(async () => ({ text: "done" }));
      await agent("backup", "workspace", backup);
      let later = false;
      let attempts = 0;
      await agent("source", "workspace", async (input) => {
        if (later) return { text: "separate task" };
        attempts++;
        input.onTrace?.({
          id: "step",
          kind: "tool",
          startedAt: new Date().toISOString(),
          ...(kind === "unknown" || kind === "read-pending"
            ? {
                tool: kind === "unknown" ? ("other" as const) : ("read" as const),
                name: "test_tool",
              }
            : kind === "pending"
              ? {
                  tool: "collaboration" as const,
                  name: "hive.hive_worktree_create",
                  status: "running" as const,
                }
              : {
                  tool: "command" as const,
                  summary:
                    kind === "push"
                      ? 'git -C "/path with space" push origin main'
                      : kind === "issue" || kind === "pr"
                        ? "gh " + kind + " comment 7 --body note"
                        : 'rg "git push" docs',
                  status: "ok" as const,
                }),
        });
        throw new AgentUpstreamError("workspace routing discovery timed out", "retry", "network");
      });
      const id = await send("source", "verify");
      if (kind === "search") {
        await vi.waitFor(
          () =>
            expect(
              db
                .invocationsForMessage(id)
                .some((i) => i.agentName === "backup" && i.status === "completed"),
            ).toBe(true),
          { timeout: 4000 },
        );
        expect(attempts).toBe(3);
        expect(backup).toHaveBeenCalledTimes(1);
        return;
      }
      await vi.waitFor(() => expect(db.invocationsForMessage(id)[0]?.status).toBe("timed_out"), {
        timeout: 4000,
      });
      later = true;
      const next = await send("source", "independent task");
      await vi.waitFor(() => expect(db.invocationsForMessage(next)[0]?.status).toBe("completed"), {
        timeout: 4000,
      });
      expect(attempts).toBe(1);
      expect(backup).not.toHaveBeenCalled();
      const items = db.invocationsForMessage(id);
      expect(items).toMatchObject([{ irreversibleSideEffect: true, status: "timed_out" }]);
      expect(items[0]?.resolution).toBeUndefined();
    },
  );

  it.each(["read-only", "workspace"] as const)(
    "rechecks the branch when a busy %s recipient finally starts",
    async (access) => {
      const { db, agent, send, cwd } = await start();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const reply = vi.fn(async () => {
        await gate;
        return { text: "done" };
      });
      await agent("backup", access, reply);
      await agent("source", "read-only", async () => {
        throw new AgentUpstreamError("quota", "s", "quota");
      });
      let id: string;
      try {
        await send("backup", "in progress");
        await vi.waitFor(() => expect(reply).toHaveBeenCalledTimes(1));
        id = await send("source", "wait for handoff");
        await vi.waitFor(() => expect(db.invocationsForMessage(id)).toHaveLength(2), {
          timeout: 3000,
        });
        await writeFile(path.join(cwd, ".git", "HEAD"), "ref: refs/heads/unrelated\n");
      } finally {
        release();
      }
      await vi.waitFor(
        () =>
          expect(db.invocationsForMessage(id).find((i) => i.agentName === "backup")).toMatchObject({
            status: "failed",
            detailText: { key: "bridge.unsafe" },
          }),
        { timeout: 4000 },
      );
      expect(reply).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["read-only", "workspace"] as const)(
    "isolates %s access, task directory and terminal, including MCP writes",
    async (access) => {
      const { db, agent, mcp, send, cwd } = await start({ plugins: true });
      const calls: { actions: number; denied: boolean; directoryDenied: boolean }[] = [];
      let lateDenied = false;
      let handoff = false;
      const backup = await agent("backup", "full", async (input) => {
        const session = handoff ? "temporary" : "regular";
        input.onSession?.(session);
        const invoke = await mcp("backup");
        const list = await invoke("hive_plugin_list");
        const { plugins } = list.structuredContent as {
          plugins: { resources: { actions: unknown[] }[] }[];
        };
        const actions = plugins[0]!.resources.flatMap((r) => r.actions).length;
        const write = await invoke("hive_plugin_write", {
          pluginId: "testing",
          resource: "issues",
          action: "report",
          clientMessageId: randomUUID(),
          input: { title: "fixture" },
        });
        const directoryDenied =
          handoff &&
          access === "read-only" &&
          (await invoke("hive_worktree_create", { slug: "denied" })).isError === true;
        calls.push({ actions, denied: write.isError === true, directoryDenied });
        if (handoff && access === "read-only") {
          // 心跳超时仍可能有工具返回。服务端尚未收到结束确认，权限上限必须保持。
          const [current] = db.listExecutingInvocations(db.findParticipant(roomId, "backup")!.id);
          db.updateInvocation(current!.id, { status: "timed_out" });
          try {
            lateDenied = (await invoke("hive_plugin_list")).isError === true;
          } finally {
            db.updateInvocation(current!.id, { status: "running" });
          }
        }
        return { text: "done", threadId: session };
      });
      const manager = new WorktreeManager({ database: db, activeInvocations: () => [] });
      const { worktree } = await manager.create(
        cwd,
        db.findParticipant(roomId, "backup")!,
        "owner",
        [randomUUID()],
        { slug: "previous" },
        "main",
      );
      expect(worktree.branch).toBe("feat/backup-previous");
      const regular = await send("backup", "normal");
      await vi.waitFor(
        () => expect(db.invocationsForMessage(regular)[0]?.status).toBe("completed"),
        { timeout: 3000 },
      );
      expect(await backup.terminal()).toContain("regular");
      expect((await backup.store.load())?.workspace).toBe(worktree.path);
      handoff = true;
      const source = vi.fn(async () => {
        throw new AgentUpstreamError("workspace routing discovery timed out", "retry", "network");
      });
      await agent("source", access, source);
      const id = await send("source", "verify");
      await vi.waitFor(
        () =>
          expect(
            db
              .invocationsForMessage(id)
              .some((i) => i.agentName === "backup" && i.status === "completed"),
          ).toBe(true),
        { timeout: 4000 },
      );
      expect(source).toHaveBeenCalledTimes(3);
      expect(backup.sessions).toEqual([{ cwd, mode: access }]);
      await vi.waitFor(() => expect(backup.close).toHaveBeenCalledTimes(1));
      expect(calls[0]?.actions).toBeGreaterThan(0);
      expect(calls[0]?.denied).toBe(false);
      if (access === "read-only") expect(lateDenied).toBe(true);
      expect(calls[1]).toEqual(
        access === "read-only" ? { actions: 0, denied: true, directoryDenied: true } : calls[0],
      );
      expect(await backup.store.load()).toMatchObject({
        threadId: "regular",
        workspace: worktree.path,
      });
      expect(await backup.terminal()).toContain("regular");
      const recipient = db.invocationsForMessage(id).find((i) => i.agentName === "backup")!;
      expect(
        db
          .connection()
          .prepare("SELECT COUNT(*) FROM managed_worktree_bindings WHERE invocation_id=?")
          .pluck()
          .get(recipient.id),
      ).toBe(0);
    },
  );
});
