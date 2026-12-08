import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { findAppCli, resolveAppCli } from "./app-cli.js";

const NODE = "/Applications/AutoClaw2.app/Contents/Resources/app/vendor/node/bin/node";
const SCRIPT = "/Applications/AutoClaw2.app/Contents/Resources/app/vendor/zcode/zcode.cjs";
const ZCODE_ELECTRON = "/Applications/ZCode.app/Contents/MacOS/ZCode";
const ZCODE_SCRIPT = "/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs";
const ZCODE_CONFIG =
  "/Applications/ZCode.app/Contents/Resources/config/provider/zcode-builtin.json";
const ZCODE_APP = [ZCODE_ELECTRON, ZCODE_SCRIPT, ZCODE_CONFIG];

function env(files: string[], extra: { platform?: NodeJS.Platform; pathValue?: string } = {}) {
  const set = new Set(files);
  return {
    home: "/h",
    platform: extra.platform ?? ("darwin" as const),
    pathValue: extra.pathValue ?? "/usr/bin",
    isExecutable: (file: string) => set.has(file),
    isFile: (file: string) => set.has(file),
  };
}

describe("findAppCli", () => {
  it("prefers ZCode.app: its Electron runs as node, with the bundled provider config", () => {
    expect(findAppCli("zcode", env([...ZCODE_APP, NODE, SCRIPT]))).toEqual({
      command: ZCODE_ELECTRON,
      args: [ZCODE_SCRIPT],
      app: "/Applications/ZCode.app",
      env: { ELECTRON_RUN_AS_NODE: "1", ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: ZCODE_CONFIG },
    });
  });

  it("prefers ZCode.app in ~/Applications over AutoClaw2.app in /Applications", () => {
    const home = ZCODE_APP.map((file) => file.replace("/Applications/", "/h/Applications/"));
    expect(findAppCli("zcode", env([...home, NODE, SCRIPT]))?.app).toBe(
      "/h/Applications/ZCode.app",
    );
  });

  it("skips a ZCode.app without the provider config and falls back to AutoClaw2.app", () => {
    expect(findAppCli("zcode", env([ZCODE_ELECTRON, ZCODE_SCRIPT, NODE, SCRIPT]))?.app).toBe(
      "/Applications/AutoClaw2.app",
    );
    expect(findAppCli("zcode", env([ZCODE_ELECTRON, ZCODE_SCRIPT]))).toBeUndefined();
  });

  it("runs ZCode with the node that ships with AutoClaw2", () => {
    expect(findAppCli("zcode", env([NODE, SCRIPT]))).toEqual({
      command: NODE,
      args: [SCRIPT],
      app: "/Applications/AutoClaw2.app",
    });
  });

  it("also looks in ~/Applications", () => {
    const node = "/h/Applications/AutoClaw2.app/Contents/Resources/app/vendor/node/bin/node";
    const script = "/h/Applications/AutoClaw2.app/Contents/Resources/app/vendor/zcode/zcode.cjs";
    expect(findAppCli("zcode", env([node, script]))?.app).toBe("/h/Applications/AutoClaw2.app");
  });

  it("needs both the node and the script, and only on macOS", () => {
    expect(findAppCli("zcode", env([SCRIPT]))).toBeUndefined();
    expect(findAppCli("zcode", env([NODE]))).toBeUndefined();
    expect(findAppCli("zcode", env([NODE, SCRIPT], { platform: "linux" }))).toBeUndefined();
  });
});

describe("resolveAppCli", () => {
  it("keeps an explicit command", () => {
    expect(resolveAppCli("zcode", "/opt/zcode-wrapper.sh", env([NODE, SCRIPT]))).toEqual({
      command: "/opt/zcode-wrapper.sh",
      args: [],
    });
  });

  it("prefers zcode on PATH", () => {
    expect(
      resolveAppCli(
        "zcode",
        "zcode",
        env([NODE, SCRIPT, "/usr/local/bin/zcode"], { pathValue: "/usr/local/bin" }),
      ),
    ).toEqual({ command: "zcode", args: [] });
  });

  it("falls back to the app, then to the bare command", () => {
    expect(resolveAppCli("zcode", "zcode", env([NODE, SCRIPT]))).toEqual({
      command: NODE,
      args: [SCRIPT],
      app: "/Applications/AutoClaw2.app",
    });
    expect(resolveAppCli("zcode", "zcode", env([]))).toEqual({ command: "zcode", args: [] });
  });
});

describe("app path constants", () => {
  // apps/server/src/agent-clis.ts 也在 App 里找 ZCode（给「Agent 运行时」页面用），两份要逐字一致，否则页面和 Bridge 找到的不是同一个
  it("apps/server and packages/superhive look for ZCode in the same apps and places", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const block = (file: string) => {
      const text = readFileSync(file, "utf8");
      const start = text.indexOf("// ZCODE_APPS begin");
      const end = text.indexOf("// ZCODE_APPS end");
      return start >= 0 && end > start ? text.slice(start, end) : undefined;
    };
    const mine = block(path.join(here, "app-cli.ts"));
    expect(mine).toContain('name: "ZCode.app"');
    expect(block(path.join(here, "../../../apps/server/src/agent-clis.ts"))).toBe(mine);
  });
});
