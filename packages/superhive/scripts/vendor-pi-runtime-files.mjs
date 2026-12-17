// pi 的预打包 bundle 里，个别依赖没法打进去，只能在运行时按路径找：codemode 的 QuickJS 沙箱用
// createRequire(import.meta.url).resolve("quickjs-wasi/quickjs.wasm") 拿到 .wasm 再 readFile。
// bundle 自己在 dist/vendor/pi/dist/bundle/ 里，这些包拷到 dist/vendor/pi/node_modules/ 下，Node 从 bundle 所在目录
// 往上找 node_modules 就能命中；npm 包和桌面端（stage.mjs 原样拷 dist）都不用再装 pi 的依赖树。
// 换 pi 版本后 bundle 多出别的 resolve("…") 时 scripts/check-release-deps.mjs 会报出来，到这里补条目。
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/**
 * 运行时按路径 resolve 的外部文件。package 是裸包名；files 是会被 resolve 到的文件（相对包目录）。
 * 每个包连同 package.json（exports 映射，resolve 子路径要靠它）和许可证一起拷。
 */
export const RUNTIME_RESOLVED_FILES = [{ package: "quickjs-wasi", files: ["quickjs.wasm"] }];

/**
 * 把 RUNTIME_RESOLVED_FILES 里的包拷到 <target>/node_modules/<name>/。
 *
 * @param {{ piDir: string, target: string, findPackage: (name: string, fromDir: string) => string | undefined }} options
 *   piDir 是 pi-coding-agent 的真实目录（从它往上找依赖，和 bundle 自己的查找起点一致）；
 *   target 是 dist/vendor/pi；findPackage 按 Node 的规则找已安装的包（vendor-pi.mjs 里有）
 * @returns {{ package: string, version: string, files: string[] }[]} 拷了哪些包、哪些文件（相对包目录）
 */
export function vendorRuntimeResolvedFiles({ piDir, target, findPackage }) {
  const vendored = [];
  for (const { package: name, files } of RUNTIME_RESOLVED_FILES) {
    const dir = findPackage(name, piDir);
    if (!dir)
      throw new Error(
        `[vendor-pi] 找不到 ${name}：@earendil-works/pi-coding-agent 的依赖没装全，先在仓库根目录 pnpm install`,
      );
    const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
    const dest = path.join(target, "node_modules", name);
    mkdirSync(dest, { recursive: true });
    const copied = ["package.json", ...files];
    for (const file of copied) {
      const from = path.join(dir, file);
      if (!existsSync(from))
        throw new Error(
          `[vendor-pi] ${name}@${pkg.version} 里没有 ${file}：换 pi 版本时核对 RUNTIME_RESOLVED_FILES`,
        );
      cpSync(from, path.join(dest, file));
    }
    const license = readdirSync(dir).find((entry) => /^(licen[cs]e|copying)(\.|$)/i.test(entry));
    if (license) {
      cpSync(path.join(dir, license), path.join(dest, license));
      copied.push(license);
    }
    vendored.push({ package: name, version: pkg.version, files: copied });
  }
  return vendored;
}
