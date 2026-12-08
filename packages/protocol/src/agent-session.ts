/** 在终端里接着 Agent 当前会话的命令；不支持的 Provider 返回 undefined */
/**
 * 在终端里跑 ZCode.app 里的 ZCode（路径里没有要转义的字符）：用 App 的 Electron 程序当 node，内置模型配置要显式指过去。
 * 会话存在 ~/.zcode，AutoClaw2.app 里那份 ZCode 起的会话也能这样接着
 */
const ZCODE_APP = "/Applications/ZCode.app/Contents";
const ZCODE_APP_RUN = `ELECTRON_RUN_AS_NODE=1 ZCODE_BUILTIN_PROVIDER_CONFIG_FILE=${ZCODE_APP}/Resources/config/provider/zcode-builtin.json ${ZCODE_APP}/MacOS/ZCode ${ZCODE_APP}/Resources/glm/zcode.cjs`;

export function resumeCommand(input: {
  provider: string;
  sessionId: string;
  cwd: string;
  platform?: string;
}): string | undefined {
  const windows = input.platform === "win32";
  const quote = windows ? windowsQuote : posixQuote;
  const id = quote(input.sessionId);
  const resume = (() => {
    switch (input.provider) {
      case "claude":
        return `claude --resume ${id}`;
      case "codex":
        return `codex resume ${id}`;
      case "opencode":
        return `opencode --session ${id}`;
      case "omp":
        return `omp --resume ${id}`;
      case "gemini":
        return `gemini --resume ${id}`;
      case "agy":
        return `agy --conversation ${id}`;
      case "grok":
        return `grok --resume ${id}`;
      case "copilot":
        return `copilot --resume=${id}`;
      case "qoder":
        return `qodercli --resume ${id}`;
      case "qodercn":
        return `qoderclicn --resume ${id}`;
      case "kimi":
        return `kimi --session ${id}`;
      case "qwen":
        return `qwen --resume ${id}`;
      case "codebuddy":
        return `codebuddy --resume ${id}`;
      case "kiro":
        return `kiro-cli chat --resume-id ${id}`;
      case "zcode":
        // 不在 PATH 上：跑 ZCode.app 里的 CLI（只在 macOS 上；装在 ~/Applications 的要自己改路径）
        return windows ? undefined : `${ZCODE_APP_RUN} --resume ${id}`;
      default:
        return undefined;
    }
  })();
  // 会话 ID 拼在选项后面：以 - 开头或带奇怪字符的不接，免得被当成别的选项（例如跳过权限确认）
  if (!resume || !/^[A-Za-z0-9][\w.:-]{0,199}$/.test(input.sessionId)) return undefined;
  if (windows && /[%!"^&|<>]/.test(input.cwd)) return undefined;
  return windows ? `cd /d ${quote(input.cwd)} && ${resume}` : `cd ${quote(input.cwd)} && ${resume}`;
}

function posixQuote(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/** cmd 的引号：% 和 ! 在引号里也会被展开，带这些字符的路径不接（resumeCommand 返回前会检查） */
function windowsQuote(value: string): string {
  return /^[\w@+=:,./\\-]+$/.test(value) ? value : `"${value.replace(/"/g, '""')}"`;
}
