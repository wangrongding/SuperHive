// 扫 pi 预打包 bundle（esbuild 压缩过的）里对包的外部引用，给 scripts/check-release-deps.mjs 用；单独成模块方便单测。
// bundle 里真正的导入都写成 from"x"、import("x")、require("x")（没有空格、双引号），这样能避开字符串里碰巧出现的
// from "..."（提示词、报错文案）。
// 还有一种是运行时按路径找文件：createRequire(import.meta.url).resolve("quickjs-wasi/quickjs.wasm")（压缩后可能叫
// require3.resolve(...)），pi 1.8.0 的 codemode 就是这样加载 quickjs.wasm 的；只看 import 会漏掉，漏掉的后果是发布后
// MODULE_NOT_FOUND（#48）。Promise.resolve("…") 的参数不是包，排除。

/** bundle 里引用外部包的写法：from"x"、import("x")、require("x")、<expr>.resolve("x")（Promise.resolve 除外） */
const EXTERNAL_SPEC_PATTERN =
  /(?:\bfrom|\bimport\(|\brequire\(|(?<!Promise\.)\bresolve\()"([a-zA-Z@][^"]*)"/g;

/**
 * @param {string} code 一个 bundle 文件的内容
 * @returns {Set<string>} 引用到的外部包说明（可能带子路径，如 quickjs-wasi/quickjs.wasm）
 */
export function vendorExternalSpecs(code) {
  const specs = new Set();
  for (const match of code.matchAll(EXTERNAL_SPEC_PATTERN)) specs.add(match[1]);
  return specs;
}

/** 取裸导入的包名：@scope/name 取前两段，其余取第一段（子路径导入归并到包） */
export function packageName(specifier) {
  const segments = specifier.split("/");
  return specifier.startsWith("@") ? segments.slice(0, 2).join("/") : segments[0];
}
