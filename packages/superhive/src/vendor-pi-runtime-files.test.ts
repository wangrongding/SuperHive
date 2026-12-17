import { createRequire } from "node:module";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error 构建脚本是纯 .mjs，没有类型声明
import * as runtimeFiles from "../scripts/vendor-pi-runtime-files.mjs";

const { RUNTIME_RESOLVED_FILES, vendorRuntimeResolvedFiles } = runtimeFiles as {
  RUNTIME_RESOLVED_FILES: { package: string; files: string[] }[];
  vendorRuntimeResolvedFiles: (options: {
    piDir: string;
    target: string;
    findPackage: (name: string, fromDir: string) => string | undefined;
  }) => { package: string; version: string; files: string[] }[];
};

/** 和 vendor-pi.mjs 一样按 Node 的规则从 fromDir 往上找 node_modules/<name> */
function findPackage(name: string, fromDir: string) {
  let dir = fromDir;
  for (;;) {
    if (path.basename(dir) !== "node_modules") {
      const candidate = path.join(dir, "node_modules", ...name.split("/"));
      if (existsSync(path.join(candidate, "package.json"))) return realpathSync(candidate);
    }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

// 用仓库里实际装的 pi（devDependencies 钉死 1.8.0）找 quickjs-wasi，查找起点和 vendor-pi.mjs 一样是 packages/superhive
const piDir = findPackage("@earendil-works/pi-coding-agent", path.join(import.meta.dirname, ".."));
if (!piDir) throw new Error("@earendil-works/pi-coding-agent 没装：先在仓库根目录 pnpm install");
let dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

describe("vendorRuntimeResolvedFiles", () => {
  it("把 quickjs-wasi 拷到 dist/vendor/pi/node_modules，bundle 所在目录往上能 resolve 到 quickjs.wasm（#48）", () => {
    const target = mkdtempSync(path.join(tmpdir(), "vendor-pi-"));
    dirs.push(target);
    // 假装 bundle 在 dist/vendor/pi/dist/bundle/chunks 里，chunk 文件不用真的存在，Node 只按路径往上找 node_modules
    const chunk = path.join(target, "dist", "bundle", "chunks", "chunk-EANOEWGP.js");

    const vendored = vendorRuntimeResolvedFiles({ piDir, target, findPackage });

    expect(vendored.map(({ package: name }) => name)).toEqual(["quickjs-wasi"]);
    const dest = path.join(target, "node_modules", "quickjs-wasi");
    // 修复前这一步是 Cannot find module 'quickjs-wasi/quickjs.wasm'（codemode 启动即报）；
    // 现在从 bundle 所在目录往上找到的是拷进 dist/vendor/pi/node_modules 的那份，而不是别处的
    // （macOS 的 /var 是 /private/var 的软链，resolve 回来的是真实路径）
    const wasm = createRequire(chunk).resolve("quickjs-wasi/quickjs.wasm");
    expect(wasm).toBe(realpathSync(path.join(dest, "quickjs.wasm")));
    // 拷的是真 wasm，不是空文件：QuickJS 的 WASM 模块以 `\0asm` 开头
    expect(readFileSync(wasm).subarray(0, 4).toString("latin1")).toBe("\0asm");
    const pkg = JSON.parse(readFileSync(path.join(dest, "package.json"), "utf8"));
    expect(pkg.name).toBe("quickjs-wasi");
    expect(vendored[0].version).toBe(pkg.version);
    // 许可证跟着包走（MIT）
    expect(vendored[0].files).toContain("LICENSE");
  });

  it("清单里有 codemode 的 quickjs.wasm：pi 1.8.0 的 codemode 用 createRequire(import.meta.url).resolve 按路径加载它", () => {
    expect(RUNTIME_RESOLVED_FILES).toEqual(
      expect.arrayContaining([{ package: "quickjs-wasi", files: ["quickjs.wasm"] }]),
    );
  });

  it("找不到包时报错，说清先 pnpm install", () => {
    const target = mkdtempSync(path.join(tmpdir(), "vendor-pi-"));
    dirs.push(target);
    expect(() =>
      vendorRuntimeResolvedFiles({ piDir, target, findPackage: () => undefined }),
    ).toThrow(/找不到 quickjs-wasi.*pnpm install/);
  });

  it("包里没有清单上的文件时报错，提示换 pi 版本要核对清单", () => {
    const fakePiDir = mkdtempSync(path.join(tmpdir(), "fake-pi-"));
    dirs.push(fakePiDir);
    const pkgDir = path.join(fakePiDir, "node_modules", "quickjs-wasi");
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({ name: "quickjs-wasi", version: "0.0.0" }),
    );
    const target = mkdtempSync(path.join(tmpdir(), "vendor-pi-"));
    dirs.push(target);
    expect(() => vendorRuntimeResolvedFiles({ piDir: fakePiDir, target, findPackage })).toThrow(
      /quickjs-wasi@0\.0\.0 里没有 quickjs\.wasm.*RUNTIME_RESOLVED_FILES/,
    );
  });
});
