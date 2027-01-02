// 独立进程专用。只模拟 ACP 对端，不创建 CLI，不执行收到的命令。
import { once } from "node:events";
import { chmodSync, writeSync } from "node:fs";
import path from "node:path";

const load = (name) =>
  process.env.SUPERHIVE_TEST_BUILT_BRIDGE === "1"
    ? import(`../dist/${name}.js`)
    : import(`../src/${name}.ts`);
const { AgentBridge } = await load("bridge");
const { AcpResponder } = await load("acp-responder");
const { RoomClient } = await load("room-client");
const { StateStore } = await load("state-store");
const { cwd, identity, mode, offline, anonymous, titleOnly, restart, resume } = JSON.parse(
  process.argv[2],
);
const finish = (result) => {
  writeSync(1, result);
  process.exit(0); // 故意不走 stop，也不能等事件循环把保存队列排空。
};
const store = new StateStore(path.join(cwd, "state"), identity);
const save = store.save.bind(store);
let lastWrite;
let writeError;
store.save = (state) => {
  if (/input-only-marker|irreversibleCommand|pendingTitles/.test(JSON.stringify(state)))
    finish("private data");
  lastWrite = save(state);
  lastWrite.catch((error) => (writeError = error.code));
  return lastWrite;
};
let room;
let disconnected;
const closed = new Promise((resolve) => (disconnected = resolve));
let rejoin;
const responder = new AcpResponder(
  { label: "Fixture", command: "fixture", args: [], cwd, access: identity.access, hive: identity },
  {
    createTransport: () => {
      let emit;
      const send = (message) => emit(JSON.stringify(message));
      return {
        onLine(listener) {
          emit = listener;
        },
        onExit() {},
        kill() {},
        write(line) {
          const { method, id, result } = JSON.parse(line);
          if (id === "permission") {
            finish(result.outcome.outcome + (writeError ? "/" + writeError : ""));
          }
          if (id === undefined) return;
          queueMicrotask(async () => {
            const sessionId = "fixture";
            if (method !== "session/prompt") {
              send({
                id,
                result:
                  method === "initialize"
                    ? { protocolVersion: 1, agentCapabilities: {} }
                    : { sessionId },
              });
              return;
            }
            // 已开工、尚无写操作的旧快照必须真实存在。
            await lastWrite;
            if (resume && !restart) {
              writeSync(1, "executing\n");
              await once(process.stdin, "data");
              if (resume === "reconnect") {
                const rejoined = new Promise((resolve) => (rejoin = resolve));
                room.socket.close();
                await rejoined;
              }
            }
            if (offline) {
              room.stop();
              await closed;
            }
            if (!restart && (mode === "denied" || mode === "completed-denied")) {
              if (process.platform === "win32" || process.getuid?.() === 0) {
                // Windows 和 root 不受 POSIX 模式位限制。
                store.save = async () => {
                  writeError = "EACCES";
                  throw Object.assign(new Error("unwritable"), { code: writeError });
                };
              } else chmodSync(path.dirname(store.filename), 0o500);
            }
            const call = {
              ...(!anonymous ? { toolCallId: "tc" } : {}),
              kind: "execute",
              title: titleOnly ? "gh pr comment 4 -b fixture" : "Shell",
              ...(!titleOnly
                ? { rawInput: { command: "gh pr comment 4 -b input-only-marker" } }
                : {}),
            };
            if (
              !restart &&
              (mode === "immediate" || mode === "saved" || mode === "completed-denied")
            ) {
              send({
                method: "session/update",
                params: {
                  sessionId,
                  update: { sessionUpdate: "tool_call", ...call, status: "completed" },
                },
              });
              if (mode === "immediate") finish("exited");
              await lastWrite.catch(() => {});
              finish(writeError ?? "saved");
            }
            send({
              id: "permission",
              method: "session/request_permission",
              params: {
                sessionId,
                toolCall: call,
                options: [{ kind: "allow_once", optionId: "yes" }],
              },
            });
          });
        },
      };
    },
  },
);
const bridge = new AgentBridge(
  {
    ...identity,
    cwd,
    roomWorkspace: cwd,
    persona: "",
    tuning: { batchWindowMs: 1 },
    onConnectionChange: (online) => {
      if (!online) disconnected();
    },
  },
  store,
  // 自动收起后若误重放，让同一模拟命令真正走一遍许可应答。
  restart && !resume ? { reply: () => finish("replayed") } : responder,
  () => {},
  (options, handlers) =>
    (room = new RoomClient(options, {
      ...handlers,
      async onSnapshot(snapshot) {
        await handlers.onSnapshot(snapshot);
        if (rejoin) rejoin();
        else if (!restart) writeSync(1, "ready\n");
      },
      onReportAck(messageId, attempt) {
        handlers.onReportAck(messageId, attempt);
        if (restart) finish("protected");
      },
    })),
);
await bridge.start();
