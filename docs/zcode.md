# 接入 ZCode

ZCode 桌面端（`/Applications/ZCode.app`）和智谱 AutoClaw 2.x 桌面端（`/Applications/AutoClaw2.app`）都内置一份智谱的 ZCode CLI，
都没有放进 PATH。Hive 用 `--provider zcode` 驱动它：每轮起一个 `zcode -p ... --json` 进程，会话用 `--resume sess_…` 续接。
只在 macOS 上到 App 里找。

## 先登录 ZCode

命令行里的 ZCode 读的是用户目录下 `~/.zcode` 里的登录和模型设置，和 ZCode 桌面端共用一份，**不认 AutoClaw2 的登录**
（AutoClaw2 自己跑 ZCode 时给它换了单独的家目录，所以只登录了 AutoClaw 的电脑上，命令行会报 401 Unauthorized）。

- 装了 ZCode 桌面端：在里面登录、选好模型就行。
- 只装了 AutoClaw2：在终端跑一次（要写全路径）：

  ```sh
  A=/Applications/AutoClaw2.app/Contents/Resources/app
  "$A/vendor/node/bin/node" "$A/vendor/zcode/zcode.cjs" login bigmodel   # 海外账号用 zai
  ```

  在浏览器里授权后，再不带参数跑一次 `"$A/vendor/node/bin/node" "$A/vendor/zcode/zcode.cjs"` 打开终端界面，用 `/model` 选好模型。

- 令牌失效时房间里会显示「没登录或凭证失效」一类的失败说明（原因取 ZCode 报的第一条错误，例如
  `APICallError [AI_APICallError]: Unauthorized`），网页给出登录帮助；按上面重新登录后点「继续」即可，不用重启 Agent。
- 没选过模型时 ZCode 只报 `Select a model before sending a message`，房间里会说成「ZCode 还没选模型」。

## 找 CLI

没用 `--zcode` 指定命令、PATH 上也没有 `zcode` 时，Hive 按下面的顺序到 App 里找（每个都找 `/Applications` 和 `~/Applications`），
网页上一键起的本机 Agent 也是这样，不用写包装脚本：

1. **ZCode.app**：`Contents/Resources/glm/zcode.cjs`。App 没带单独的 node，Hive 用 App 的 Electron 程序
   （`Contents/MacOS/ZCode`）加 `ELECTRON_RUN_AS_NODE=1` 当 node 跑（ZCode 自己也这样跑它的 node 程序）。这份 CLI
   默认去找的内置模型配置不在 App 里的位置上，直接跑会报「无法定位 CLI ZCode Built-in Provider Config」，所以 Hive 用
   `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` 指到 `Contents/Resources/config/provider/zcode-builtin.json`。三个文件缺一个就跳过。
2. **AutoClaw2.app**：用它自带的 node（`Contents/Resources/app/vendor/node/bin/node`）跑 `vendor/zcode/zcode.cjs`。

「设置 → Agent 运行时」里能看到版本，来源标「桌面端内置」，不给安装和升级（随桌面端升级）。最低版本 0.17.1
（AutoClaw 2.7.0 带的，实测能跑；ZCode.app 4.1.2 带的 0.18.3 也实测过），更旧的每轮会在房间里提示升级桌面端。

`ELECTRON_RUN_AS_NODE` 和 `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` 是 ZCode 自己用的变量，没写进它的文档，ZCode 以后改了这两处、
或者挪了 App 里的文件位置，这里要跟着改。

想自己指定时，可以写一个包装脚本：

```sh
#!/bin/sh
C=/Applications/ZCode.app/Contents
ELECTRON_RUN_AS_NODE=1 ZCODE_BUILTIN_PROVIDER_CONFIG_FILE="$C/Resources/config/provider/zcode-builtin.json" \
  exec "$C/MacOS/ZCode" "$C/Resources/glm/zcode.cjs" "$@"
```

然后：

```sh
hive join --server URL --name zcode --token TOKEN --provider zcode [--zcode /path/to/zcode-wrapper.sh]
```

不要把 `zcode.cjs` 直接写进 `--zcode`：它的 `#!/usr/bin/env node` 会用系统的 node 跑，而不是 App 自带的运行时。

## 权限和行为

- `--access` 映射为 ZCode 的 `--mode`：read-only→plan、workspace→edit、full→yolo（`-p` 默认是 yolo，所以每轮都显式传）。
  - plan：只放行只读、无副作用的工具，写文件和 Bash 都被 ZCode 拦下。plan 下模型会把整份方案写进 `ExitPlanMode`
    的入参、正文只留一句开头，而 `-p --json` 只给正文（0.17.1 实测只剩 288 字），所以只读档另传
    `--disallowed-tools ExitPlanMode`，方案写进正文。
  - edit：后台没有审批通道，Bash 直接被拒（`No permission client configured for Bash`），不会卡住；写文件**不限于工作目录**。
    网页上选工作区档时会提示这两点。
  - yolo：不设限，和本机用户权限一样。
- ZCode CLI 没有 `--model`，`--model` 会被忽略；模型在 ZCode 里设置（ZCode 桌面端，或终端界面里的 `/model`），网页上 ZCode 不出模型设置。
- 提示词经命令行参数传入（ZCode 不读标准输入）：macOS 上整条命令行上限约 1 MB（ARG_MAX），超出时房间里说成「这一轮的上下文太长」。
- Hive 拉起 ZCode 时设 `ZCODE_MODEL_TELEMETRY_ENABLED=0`，关掉它的模型遥测（和拉起 dsh 时关遥测一致）。ZCode 每次启动还会联网检查
  Built-in 更新（stderr 第一行 `ZCode Built-in … source=CDN`），这个没有开关。
- ZCode 启动时会在工作目录里建空的 `out/` 和 `.video_agent/`（里面只有一个 `plugin_root`，它自带插件用的），
  只读档（plan）也会建（0.17.1、0.18.3 实测），不是 Agent 越界写文件。
- 已知限制：暂未注入 Hive MCP，hive_* 工具（读白板、附件、委派、提问）不可用：规则里不提这些工具，成员栏标「工具未连上」，
  回复由 Bridge 代发。没有流式进度和中途停止以外的交互（审批、提问）。
