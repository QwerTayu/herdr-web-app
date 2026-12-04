import { DisconnectedError, HcError } from "../protocol/index.ts";
import { pathToPaste } from "./file-name.ts";
import type { Pane, Target } from "./pane.ts";
import { type Picked, prepare, type Refusal } from "./prepare.ts";
import { type Readable, Store } from "./store.ts";

export type Sending =
  | { readonly kind: "idle" }
  /** 選んだときに切れていた。つながったら送り始める。 */
  | { readonly kind: "waiting"; readonly total: number }
  /** `total` 個のうちの `index` 個目（1 から）を送っている。`progress` は、その 1 つの届いた割合で、わからなければ null。 */
  | { readonly kind: "sending"; readonly index: number; readonly total: number; readonly progress: number | null }
  /** 送っていないものがある。人が閉じるか、次に送るまで残る。 */
  | { readonly kind: "failed"; readonly sent: number; readonly failures: readonly Failure[] };

/** `why` の `refused` は、core が断ったときで、`message` は core の言葉。 */
export type Failure = { readonly name: string } & (
  | { readonly why: Refusal | Interruption }
  | { readonly why: "refused"; readonly message: string }
);

/** 残りをすべてやめるわけ。送り直すかは、人が決める。 */
type Interruption =
  /** 別の端末に移ったか、一覧に戻った。 */
  | "left"
  | "disconnected"
  | "ended";

type Batch = {
  readonly target: Target;
  readonly files: Picked[];
  /** `files` のうち、済んだ数。送り終えたものと、送れなかったものがある。 */
  done: number;
  /** 端末に貼り付けた数。 */
  sent: number;
  started: boolean;
  readonly failures: Failure[];
  readonly aborting: AbortController;
};

/**
 * 選んだファイルを、選んだときに開いていた端末のそばに 1 つずつ置き、その場所を貼り付ける。
 * ほかの端末には貼り付けず、途中で切れても自分では送り直さない。
 */
export class FileSender {
  readonly #pane: Pane;
  readonly #state = new Store<Sending>({ kind: "idle" });
  #batch: Batch | null = null;

  constructor(pane: Pane) {
    this.#pane = pane;
    pane.state.subscribe(() => this.#follow());
  }

  get state(): Readable<Sending> {
    return this.#state;
  }

  /** `target` は、人が選び始めたときに開いていた端末。送っている途中なら、続きに足す。 */
  send(files: readonly Picked[], target: Target | null): void {
    if (files.length === 0 || !target) return;
    const batch = this.#batch;
    const state = this.#state.get();
    if (batch && batch.target !== target) {
      batch.failures.push(...files.map(({ file }) => ({ name: file.name, why: "left" }) as const));
    } else if (batch && (state.kind === "waiting" || state.kind === "sending")) {
      batch.files.push(...files);
      this.#state.set({ ...state, total: batch.files.length });
    } else {
      const aborting = new AbortController();
      this.#batch = { target, files: [...files], done: 0, sent: 0, started: false, failures: [], aborting };
      this.#state.set({ kind: "waiting", total: files.length });
      this.#follow();
    }
  }

  /** 人がやめた。送り終えたものは、端末に残る。 */
  cancel(): void {
    this.#batch?.aborting.abort();
    this.#batch = null;
    this.#state.set({ kind: "idle" });
  }

  /** 端末の様子に合わせて、送り始めるか、残りをやめる。 */
  #follow(): void {
    const batch = this.#batch;
    if (!batch) return;
    const { kind } = this.#pane.state.get();
    if (this.#pane.target !== batch.target) this.#interrupt(batch, "left");
    else if (kind === "ended" || kind === "refused") this.#interrupt(batch, "ended");
    else if (kind !== "open" && batch.started) this.#interrupt(batch, "disconnected");
    else if (kind === "open" && !batch.started) void this.#run(batch);
  }

  async #run(batch: Batch): Promise<void> {
    batch.started = true;
    for (;;) {
      const picked = batch.files[batch.done];
      if (!picked) return this.#finish(batch);
      const failure = await this.#sendOne(batch, picked);
      // 途中でやめた。
      if (batch !== this.#batch) return;
      batch.done++;
      if (failure) batch.failures.push(failure);
      else batch.sent++;
    }
  }

  async #sendOne(batch: Batch, picked: Picked): Promise<Failure | null> {
    const { name } = picked.file;
    const show = (progress: number | null) => {
      if (batch !== this.#batch) return;
      this.#state.set({ kind: "sending", index: batch.done + 1, total: batch.files.length, progress });
    };
    show(null);
    const prepared = await prepare(picked, new Date());
    if (batch !== this.#batch) return null;
    if (prepared.kind === "refused") return { name, why: prepared.why };
    try {
      const machine = batch.target.machine.state.get();
      if (machine.kind !== "online") throw new DisconnectedError("マシンとつながっていない");
      const path = await machine.connection.put({
        terminal: batch.target.address,
        name: prepared.name,
        bytes: prepared.bytes,
        signal: batch.aborting.signal,
        onProgress: (received) => show(received / prepared.bytes.length),
      });
      if (batch === this.#batch && path !== null) this.#pane.paste(pathToPaste(path));
      return null;
    } catch (error) {
      const gone = error instanceof HcError && (error.kind === "finished" || error.kind === "not_found");
      if (gone) this.#interrupt(batch, "ended");
      else if (error instanceof DisconnectedError) this.#interrupt(batch, "disconnected");
      return { name, why: "refused", message: error instanceof Error ? error.message : String(error) };
    }
  }

  #interrupt(batch: Batch, why: Interruption): void {
    if (batch !== this.#batch) return;
    batch.aborting.abort();
    batch.failures.push(...batch.files.slice(batch.done).map(({ file }) => ({ name: file.name, why })));
    this.#finish(batch);
  }

  #finish({ failures, sent }: Batch): void {
    this.#batch = null;
    this.#state.set(failures.length === 0 ? { kind: "idle" } : { kind: "failed", sent, failures });
  }
}
