import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Recognizer } from "./tinyasr";

const wasm = readFileSync(path.join(import.meta.dirname, "tinyasr.wasm"));

afterEach(() => {
  vi.restoreAllMocks();
});

describe("TinyASR", () => {
  it("wasm 是官方那一份，许可证随网页发布", () => {
    const sha256 = createHash("sha256").update(wasm).digest("hex");
    expect(sha256).toBe("feaf674f85b66ff80243397f3c10f103d5eef92ffae277490601ea45af2eb0e7");
    expect(readFileSync(path.join(import.meta.dirname, "README.md"), "utf8")).toContain(sha256);
    const license = (name: string) => {
      const file = path.join(import.meta.dirname, "../../public/licenses", name);
      return existsSync(file) ? readFileSync(file, "utf8") : "";
    };
    expect(license("tinyasr.txt")).toContain("Apache License");
    // 人声检测的模型是另一家的，MIT 要求带上版权声明和全文
    expect(license("silero-vad.txt")).toMatch(
      /MIT License[\s\S]*Copyright \(c\) 2020-present Silero Team[\s\S]*THE SOFTWARE IS PROVIDED "AS IS"/,
    );
  });

  it("接口版本对得上；模型不对时报出原因，不会崩", async () => {
    const recognizer = await Recognizer.create(wasm);
    expect(recognizer.version).toBe(10);
    expect(() => recognizer.load(new Uint8Array(2_000_000), new Uint8Array(10))).toThrow(/\w+/);
    // 没装模型就开始，也是报错
    expect(() =>
      recognizer.start("zh-Hans", { title: "SuperHive", caption: "", description: "README" }),
    ).toThrow();
  });

  it("按 C 接口顺序 (title, description, caption, 0) 传入三级热词并配对释放内存", async () => {
    const memory = new WebAssembly.Memory({ initial: 1 });
    let nextPtr = 64;
    const allocated = new Map<number, number>();
    const contextCalls: Array<{
      session: number;
      title: string | null;
      description: string | null;
      caption: string | null;
      score: number;
    }> = [];
    const readCString = (ptr: number): string | null => {
      if (ptr === 0) return null;
      const bytes = new Uint8Array(memory.buffer);
      const end = bytes.indexOf(0, ptr);
      return new TextDecoder().decode(bytes.slice(ptr, end));
    };

    const fakeExports = {
      memory,
      tinyasr_version: () => 10,
      tinyasr_alloc: (bytes: number) => {
        const ptr = nextPtr;
        nextPtr += Math.max(bytes, 1) + 8;
        allocated.set(ptr, bytes);
        return ptr;
      },
      tinyasr_dealloc: (ptr: number, bytes: number) => {
        expect(allocated.get(ptr)).toBe(bytes);
        allocated.delete(ptr);
      },
      tinyasr_clock: () => 1,
      tinyasr_load: () => 100,
      tinyasr_session_new: () => 42,
      tinyasr_session_set_context: (
        session: number,
        title: number,
        description: number,
        caption: number,
        score: number,
      ) => {
        contextCalls.push({
          session,
          title: readCString(title),
          description: readCString(description),
          caption: readCString(caption),
          score,
        });
      },
      tinyasr_session_push: () => 0,
      tinyasr_session_finish: () => 0,
      tinyasr_session_free: () => undefined,
    };

    vi.spyOn(WebAssembly, "instantiate").mockResolvedValue({
      instance: { exports: fakeExports } as unknown as WebAssembly.Instance,
      module: {} as WebAssembly.Module,
    } as unknown as WebAssembly.Instance);

    const recognizer = await Recognizer.create(new Uint8Array(0));
    recognizer.start("zh-Hans", {
      title: "SuperHive , 多维表格",
      caption: "codex2 , Tiptap",
      description: "TypeScript , React",
    });
    recognizer.start("zh-Hans", {
      title: "",
      caption: "codex2",
      description: "",
    });
    recognizer.start("zh-Hans", {
      title: "",
      caption: "",
      description: "",
    });

    expect(contextCalls).toEqual([
      {
        session: 42,
        title: "SuperHive , 多维表格",
        description: "TypeScript , React",
        caption: "codex2 , Tiptap",
        score: 0,
      },
      {
        session: 42,
        title: null,
        description: null,
        caption: "codex2",
        score: 0,
      },
    ]);
    expect(allocated.size).toBe(0);
  });
});
