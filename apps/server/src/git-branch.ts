import { spawnSync } from "node:child_process";
import path from "node:path";
import { userFs } from "./user-fs.js";

const { lstatSync, readFileSync, statSync } = userFs;

/** Git 先跟随软链再走 ..。path.resolve 和 path.join 都会提前消掉 link/..。 */
export function gitPath(directory: string, value: string) {
  return path.isAbsolute(value) ? value : directory + path.sep + value;
}

export function realGitPath(directory: string, value: string) {
  return userFs.realpathSync.native(gitPath(directory, value));
}

/**
 * 目录所在 git 仓库的当前分支（直接读 .git/HEAD，不起 git 进程）。
 * 支持 worktree / submodule 的 `.git` 文件；分离 HEAD 时返回短提交号；不在仓库里返回 undefined。
 */
export function gitBranch(dir: string): string | undefined {
  return inspectBranch(dir, false) ?? undefined;
}

/** undefined 表示普通目录，null 表示发现了 Git 元数据但不能核实分支。后者不能交接。 */
export function handoffBranch(dir: string) {
  return inspectBranch(dir, true);
}

/** 只在接力核验时让 Git 一次解析提交、根树和最终引用（含 packed-refs 和多级符号引用）。
 * 固定检查实际发现的仓库，不能因工作树损坏而误认父仓库，也不能联网补取缺失的对象。 */
function usableCheckout(root: string, gitDir: string, branch: string): boolean {
  const check = spawnSync(
    "git",
    [
      "--no-replace-objects",
      "-C",
      root,
      "rev-parse",
      "--absolute-git-dir",
      "--git-common-dir",
      "--show-toplevel",
      "HEAD^{commit}",
      "HEAD^{tree}",
      "--symbolic-full-name",
      "--verify",
      "--quiet",
      "HEAD",
    ],
    {
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
        GIT_OPTIONAL_LOCKS: "0",
        GIT_TERMINAL_PROMPT: "0",
        GIT_NO_LAZY_FETCH: "1",
        GIT_ALLOW_PROTOCOL: "",
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
      timeout: 1000,
      maxBuffer: 16 * 1024,
    },
  );
  if (check.status !== 0 || check.error) return false;
  const lines = check.stdout.replace(/\r?\n$/, "").split(/\r?\n/);
  const [own, common, top, commit, tree, ref] = lines;
  const oid = /^(?:[a-f\d]{40}|[a-f\d]{64})$/;
  if (
    lines.length !== 6 ||
    !own ||
    !common ||
    !top ||
    !commit ||
    !oid.test(commit) ||
    !tree ||
    !oid.test(tree) ||
    tree.length !== commit.length ||
    ref !== `refs/heads/${branch}`
  )
    return false;
  const shared = realGitPath(root, common);
  const actual = realGitPath(root, own);
  const checkout = userFs.realpathSync.native(root);
  if (actual !== shared) {
    // 工作树移动或指针串到另一棵树时，只有正向 gitdir 和 HEAD 看起来仍然正常。
    const backlink = readFileSync(path.join(actual, "gitdir"), "utf8").replace(/[\r\n]+$/, "");
    if (
      path.dirname(actual) !== path.join(shared, "worktrees") ||
      realGitPath(actual, backlink) !== path.join(checkout, ".git")
    )
      return false;
  }
  return (
    actual === userFs.realpathSync.native(gitDir) &&
    realGitPath(root, top) === checkout &&
    statSync(path.join(shared, "objects")).isDirectory()
  );
}

function inspectBranch(dir: string, handoff: boolean): string | null | undefined {
  let current = path.resolve(dir);
  for (;;) {
    const dotGit = path.join(current, ".git");
    try {
      const entry = lstatSync(dotGit, { throwIfNoEntry: false });
      if (entry) {
        if (handoff && !entry.isFile() && !entry.isDirectory()) return null;
        return headOf(dotGit, current, handoff) ?? null;
      }
    } catch {
      return null;
    }
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function headOf(dotGit: string, root: string, handoff: boolean): string | undefined {
  try {
    let gitDir = dotGit;
    if (statSync(dotGit).isFile()) {
      // Git 只把冒号后的第一个空格当作分隔符，路径首尾的空格属于目录名。
      const prefix = "gitdir: ";
      const text = readFileSync(dotGit, "utf8");
      if (!text.startsWith(prefix)) return undefined;
      const pointer = text.slice(prefix.length).replace(/[\r\n]+$/, "");
      if (!pointer) return undefined;
      gitDir = realGitPath(root, pointer);
    }
    const file = path.join(gitDir, "HEAD");
    if (handoff && !lstatSync(file).isFile()) return;
    const raw = readFileSync(file, "utf8");
    const head = handoff ? raw.replace(/\r?\n$/, "") : raw.trim();
    if (handoff) {
      // 分离 HEAD 的短哈希只用于展示，不能当作交接时的分支凭据。
      const branch = /^ref: refs\/heads\/(.+)$/.exec(head)?.[1];
      if (
        !branch ||
        /\p{Cc}/u.test(branch) ||
        branch.startsWith("-") ||
        branch.endsWith(".") ||
        /[\s~^:?*[\\]|\.\.|@\{/.test(branch) ||
        branch.split("/").some((part) => !part || part.startsWith(".") || part.endsWith(".lock"))
      )
        return;
      return usableCheckout(root, gitDir, branch) && readFileSync(file, "utf8") === raw
        ? branch
        : undefined;
    }
    const ref = head.match(/^ref:\s*refs\/heads\/(.+)$/)?.[1];
    if (ref) return ref;
    return /^[0-9a-f]{7,}$/i.test(head) ? head.slice(0, 7) : undefined;
  } catch {
    return undefined;
  }
}
