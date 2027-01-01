/**
 * TinyASR（见 README.md）的 WebAssembly 接口。在 voice-worker.ts 里用：装模型、识别都会占住线程。
 * 声音一律是 16 kHz 单声道 float32。
 */
type Exports = {
  memory: WebAssembly.Memory;
  tinyasr_version(): number;
  tinyasr_alloc(bytes: number): number;
  tinyasr_dealloc(at: number, bytes: number): void;
  tinyasr_clock(): number;
  tinyasr_load(
    asr: number,
    asrBytes: number,
    vad: number,
    vadBytes: number,
    error: number,
    errorBytes: number,
  ): number;
  tinyasr_session_new(
    models: number,
    lang: number,
    clock: number,
    beam: number,
    lowCpu: number,
    error: number,
    errorBytes: number,
  ): number;
  tinyasr_session_set_context(
    session: number,
    title: number,
    description: number,
    caption: number,
    score: number,
  ): void;
  tinyasr_session_push(session: number, samples: number, count: number): number;
  tinyasr_session_finish(session: number): number;
  tinyasr_session_free(session: number): void;
};

export type Word = { text: string; join?: boolean };
/**
 * 传给 TinyASR `tinyasr_session_set_context` 的三级热词（权重：title 2.0 > caption 1.3 > description 1.0）。
 * 各槽位为空串时传 NULL（0）。
 */
export type RecognizerContext = {
  title: string;
  caption: string;
  description: string;
};
export type RecognizerEvent =
  /** 已经定下来的词，接在前面的后面 */
  | { type: "commit"; words: Word[] }
  /** 这句还没说完，下次会整段换掉 */
  | { type: "partial"; open: Word[]; tail: Word[] }
  | { type: "eou" };

const ERROR_BYTES = 512;

export class Recognizer {
  readonly #wasm: Exports;
  #models = 0;

  private constructor(wasm: Exports) {
    this.#wasm = wasm;
  }

  static async create(module: BufferSource): Promise<Recognizer> {
    const { instance } = await WebAssembly.instantiate(module, {
      env: { now: () => performance.now() / 1000 },
    });
    return new Recognizer(instance.exports as unknown as Exports);
  }

  get version(): number {
    return this.#wasm.tinyasr_version();
  }

  /** 识别模型和人声检测模型；内容会被复制进去，调用方的可以丢掉 */
  load(asr: Uint8Array, vad: Uint8Array): void {
    this.#models = this.#bytes(asr, (asrAt) =>
      this.#bytes(vad, (vadAt) =>
        this.#checked((error) =>
          this.#wasm.tinyasr_load(asrAt, asr.length, vadAt, vad.length, error, ERROR_BYTES),
        ),
      ),
    );
  }

  /** hotwords：三级上下文热词（title 2.0 > caption 1.3 > description 1.0）；只影响拿不准的时候选哪个 */
  start(lang: string, hotwords: RecognizerContext): RecognizerSession {
    const wasm = this.#wasm;
    const session = this.#text(lang, (langAt) =>
      this.#checked((error) =>
        // beam 0 是默认宽度：热词只在这时起作用
        wasm.tinyasr_session_new(
          this.#models,
          langAt,
          wasm.tinyasr_clock(),
          0,
          0,
          error,
          ERROR_BYTES,
        ),
      ),
    );
    const { title, caption, description } = hotwords;
    if (title || description || caption) {
      this.#optionalText(title, (titleAt) =>
        this.#optionalText(description, (descriptionAt) =>
          this.#optionalText(caption, (captionAt) =>
            // C 接口参数顺序是 (session, title, description, caption, score)：description 在 caption 前面
            wasm.tinyasr_session_set_context(session, titleAt, descriptionAt, captionAt, 0),
          ),
        ),
      );
    }
    return {
      push: (samples) =>
        this.#bytes(new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength), (at) =>
          this.#events(wasm.tinyasr_session_push(session, at, samples.length)),
        ),
      finish: () => this.#events(wasm.tinyasr_session_finish(session)),
      free: () => wasm.tinyasr_session_free(session),
    };
  }

  #bytes<T>(bytes: Uint8Array, use: (at: number) => T): T {
    const at = this.#wasm.tinyasr_alloc(bytes.length);
    if (!at) throw new Error("out of memory");
    try {
      // 每次重新取 buffer：分配可能让内存变大，旧的就作废了
      new Uint8Array(this.#wasm.memory.buffer).set(bytes, at);
      return use(at);
    } finally {
      this.#wasm.tinyasr_dealloc(at, bytes.length);
    }
  }

  #text<T>(text: string, use: (at: number) => T): T {
    return this.#bytes(new TextEncoder().encode(`${text}\0`), use);
  }

  #optionalText<T>(text: string, use: (at: number) => T): T {
    return text ? this.#text(text, use) : use(0);
  }

  #string(at: number): string {
    const memory = new Uint8Array(this.#wasm.memory.buffer);
    return new TextDecoder().decode(memory.slice(at, memory.indexOf(0, at)));
  }

  #events(at: number): RecognizerEvent[] {
    return at ? (JSON.parse(this.#string(at)) as RecognizerEvent[]) : [];
  }

  /** 返回 0 是失败，原因写在 error 里 */
  #checked(call: (error: number) => number): number {
    return this.#bytes(new Uint8Array(ERROR_BYTES), (error) => {
      const result = call(error);
      if (!result) throw new Error(this.#string(error));
      return result;
    });
  }
}

export type RecognizerSession = {
  push(samples: Float32Array): RecognizerEvent[];
  finish(): RecognizerEvent[];
  free(): void;
};
