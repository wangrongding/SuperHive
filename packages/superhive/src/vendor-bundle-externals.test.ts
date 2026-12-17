import { describe, expect, it } from "vitest";
// @ts-expect-error 构建脚本是纯 .mjs，没有类型声明
import * as externals from "../scripts/vendor-bundle-externals.mjs";

const { packageName, vendorExternalSpecs } = externals as {
  packageName: (specifier: string) => string;
  vendorExternalSpecs: (code: string) => Set<string>;
};

describe("vendorExternalSpecs", () => {
  it("认得 bundle 里三种写的外部导入（压缩后没有空格、双引号）", () => {
    const code = `import{x}from"@scope/pkg";const a=await import("pkg-b"),b=require("pkg-c/sub");`;
    expect([...vendorExternalSpecs(code)].sort()).toEqual(["@scope/pkg", "pkg-b", "pkg-c/sub"]);
  });

  it("认得运行时按路径 resolve 的文件：codemode 的 quickjs.wasm（#48），压缩后 require3.resolve 也算", () => {
    const code =
      `getQuickJSWasmPath(){return createRequire(import.meta.url).resolve("quickjs-wasi/quickjs.wasm")}` +
      `let t=require3.resolve("typebox/value")`;
    expect([...vendorExternalSpecs(code)].sort()).toEqual([
      "quickjs-wasi/quickjs.wasm",
      "typebox/value",
    ]);
  });

  it("Promise.resolve 和非字符串参数的 path.resolve 不算外部包", () => {
    const code = `Promise.resolve("legacy");path3.resolve(__dirname,"../..","index.js");Promise.resolve("aborted")`;
    expect([...vendorExternalSpecs(code)]).toEqual([]);
  });

  it('带空格的 from "..." 多半是提示词、报错文案里的字符串，不算（原有行为）', () => {
    expect([...vendorExternalSpecs(`throw new Error('use from "node:path" instead')`)]).toEqual([]);
  });
});

describe("packageName", () => {
  it("子路径归并到包：@scope/name 取前两段，其余取第一段", () => {
    expect(packageName("quickjs-wasi/quickjs.wasm")).toBe("quickjs-wasi");
    expect(packageName("@aws-sdk/signature-v4-crt")).toBe("@aws-sdk/signature-v4-crt");
    expect(packageName("@scope/pkg/sub")).toBe("@scope/pkg");
  });
});
