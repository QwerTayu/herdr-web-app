import {
  type AbsolutePath,
  type Call,
  DisconnectedError,
  FileError,
  type FileProblem,
  fetchRemoteFile,
  type FolderListing,
  type HttpUrl,
  listEntries,
  listFolder,
  readFile,
  stampOf,
} from "../protocol/index.ts";
import type { Machine } from "./machine.ts";
import { type Readable, Store } from "./store.ts";

// ビューアーが開くファイルを、マシンから読む。読んだものは、このページのメモリにだけ置く。

/** マシン 1 台のファイルを読む道。 */
export interface Files {
  /** やめたら null。読めなければ FileError、マシンにつながっていなければ DisconnectedError。 */
  read(
    path: AbsolutePath,
    signal: { readonly aborted: boolean },
    onProgress: (received: number, total: number) => void,
    /** これより大きければ、中身を読まずに tooBig。既定は MAX_READ_BYTES。 */
    maxBytes?: number,
  ): Promise<Uint8Array<ArrayBuffer> | null>;
  /** フォルダの中の、ふつうのファイルの名前。 */
  list(folder: AbsolutePath): Promise<readonly string[]>;
  /** フォルダの中のものを、フォルダかどうかを付けて。木に出すために使う。 */
  entries(folder: AbsolutePath): Promise<FolderListing>;
  /** 大きさと書き換えた時刻。書き換わったかを比べるだけに使う。 */
  stamp(path: AbsolutePath): Promise<string>;
  /** 次にマシンとつながったら、1 度だけ `then` を呼ぶ。返した関数で取りやめる。 */
  whenOnline(then: () => void): () => void;
}

/** ネットの画像をマシンで取る道も持つ `Files`。書き換わったかは、`Files.stamp` で見る。 */
export interface ViewerFiles extends Files {
  fetchRemote(url: HttpUrl): Promise<Uint8Array<ArrayBuffer>>;
}

/** `machine` の core に頼む。つながっていなければ DisconnectedError。 */
export function callOn(machine: Machine): Call {
  return (method, params) => {
    const state = machine.state.get();
    if (state.kind !== "online") return Promise.reject(new DisconnectedError("Not connected to the machine"));
    return state.connection.call(method, params);
  };
}

/** `machine` のファイル。`on` は、その core が足した別のマシンの名前。 */
export function filesOn(machine: Machine, on: string | null = null): ViewerFiles {
  const call = callOn(machine);
  return {
    read: (path, signal, onProgress, maxBytes) => readFile(call, { file: { path, on }, signal, onProgress, maxBytes }),
    list: (folder) => listFolder(call, { path: folder, on }),
    entries: (folder) => listEntries(call, { path: folder, on }),
    stamp: (path) => stampOf(call, { path, on }),
    fetchRemote: (url) => fetchRemoteFile(call, url, on),
    whenOnline(then) {
      const stop = machine.state.subscribe(({ kind }) => {
        if (kind !== "online") return;
        stop();
        then();
      });
      return stop;
    },
  };
}

/** 読めなかったわけ。`offline` は、マシンにつながっていないか、読む途中で切れた。 */
export type LoadProblem = FileProblem | "offline";

export type LoadState<T> =
  /** 大きさがわかるまで、`total` は null。 */
  | { readonly kind: "reading"; readonly received: number; readonly total: number | null }
  | { readonly kind: "read"; readonly value: T; readonly bytes: number }
  /** 人がやめた。 */
  | { readonly kind: "stopped" }
  | { readonly kind: "failed"; readonly problem: LoadProblem };

/**
 * ファイル 1 つを読み、`open` で使う形にする。バイト列は持ち続けない。`close` は、その形を捨てるときに呼ぶ。
 * `open` は、読み込みを待つこともできる。使える中身でなければ FileError を投げると、読めなかったことになる。
 * マシンとの接続が切れて読めなかったら、つながったときに読み直す。
 */
export class FileLoad<T> {
  readonly #files: Files;
  readonly #path: AbsolutePath;
  readonly #open: (bytes: Uint8Array<ArrayBuffer>) => T | Promise<T>;
  readonly #close: (value: T) => void;
  readonly #maxBytes: number | undefined;
  readonly #state = new Store<LoadState<T>>({ kind: "reading", received: 0, total: null });
  /** 今の読み。やめたり読み直したりしたら、前の読みから届いたものは捨てる。 */
  #reading = { aborted: false };
  #started = false;
  #stopWaiting = () => {};

  constructor(
    files: Files,
    path: AbsolutePath,
    open: (bytes: Uint8Array<ArrayBuffer>) => T | Promise<T>,
    close: (value: T) => void,
    maxBytes?: number,
  ) {
    this.#files = files;
    this.#path = path;
    this.#open = open;
    this.#close = close;
    this.#maxBytes = maxBytes;
  }

  get state(): Readable<LoadState<T>> {
    return this.#state;
  }

  /** 見せ始めた。何度呼んでも、読むのは 1 度。 */
  start(): void {
    if (this.#started) return;
    this.#started = true;
    void this.#read();
  }

  /** 読めなかったか、やめたものを、初めから読み直す。 */
  retry(): void {
    this.#started = true;
    void this.#read();
  }

  stop(): void {
    if (this.#state.get().kind !== "reading") return;
    this.#cancel();
    this.#state.set({ kind: "stopped" });
  }

  dispose(): void {
    this.#cancel();
    this.#state.set({ kind: "stopped" });
  }

  async #read(): Promise<void> {
    this.#cancel();
    const reading = { aborted: false };
    this.#reading = reading;
    this.#state.set({ kind: "reading", received: 0, total: null });
    try {
      const bytes = await this.#files.read(
        this.#path,
        reading,
        (received, total) => {
          if (!reading.aborted) this.#state.set({ kind: "reading", received, total });
        },
        this.#maxBytes,
      );
      if (reading.aborted || !bytes) return;
      const value = await this.#open(bytes);
      // 待っている間にやめたか読み直した。使う形にしたものは、ここで捨てる。
      if (reading.aborted) {
        this.#close(value);
        return;
      }
      this.#state.set({ kind: "read", value, bytes: bytes.length });
    } catch (error) {
      if (reading.aborted) return;
      const problem = error instanceof FileError ? error.problem : error instanceof DisconnectedError ? "offline" : "failed";
      this.#state.set({ kind: "failed", problem });
      if (problem === "offline") this.#stopWaiting = this.#files.whenOnline(() => void this.#read());
    }
  }

  /** 読んでいるものをやめ、読んだものを捨てる。 */
  #cancel(): void {
    this.#reading.aborted = true;
    this.#stopWaiting();
    const state = this.#state.get();
    if (state.kind === "read") this.#close(state.value);
  }
}
