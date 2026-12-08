import { DisconnectedError, HcError } from "../protocol/index.ts";
import { pathToPaste } from "./file-name.ts";
import type { Pane } from "./pane.ts";
import { type Picked, prepare, type Refusal } from "./prepare.ts";
import { type Readable, Store } from "./store.ts";

export type Sending =
  | { readonly kind: "idle" }
  /** 切れているが、まだ何も届いていない。つながったら送り始める。 */
  | { readonly kind: "waiting"; readonly total: number }
  /** `total` 個のうちの `index` 個目（1 から）を送っている。`progress` は、その 1 つの届いた割合で、わからなければ null。 */
  | { readonly kind: "sending"; readonly index: number; readonly total: number; readonly progress: number | null }
  /**
   * ほかは送り終えた。残ったものは、撮った場所などの記録を除けないので、そのまま送るかを人に聞いている。
   * 接続は使っていないので、切れても、答えるまで待つ。
   */
  | { readonly kind: "asking"; readonly names: readonly string[] }
  /**
   * 送っていないものがある。人が閉じるか、次に送るまで残る。
   * `retriable` は、端末を開いていて、もう一度送れるものがあるとき。
   */
  | {
      readonly kind: "failed";
      readonly sent: number;
      readonly failures: readonly Failure[];
      readonly retriable: boolean;
    };

/** `why` の `refused` は、core が断ったときで、`message` は core の言葉。 */
export type Failure = {
  readonly name: string;
  /** もう一度送るときのもの。core に届いたかもしれないものと、何度送っても同じものは null。 */
  readonly again: Item | null;
} & (
  | { readonly why: Refusal | Interruption | "uncertain" }
  | { readonly why: "refused"; readonly message: string }
);

/** `agreed` は、撮った場所などの記録があっても送ると、人が決めたもの。 */
type Item = Picked & { readonly agreed?: true };

/** 残りをすべてやめるわけ。送り直すかは、人が決める。 */
type Interruption =
  /** 端末が見えなくなった。別の端末に移ったか、一覧に戻った。 */
  | "left"
  | "disconnected"
  | "ended";

type Batch = {
  /** 送り始めたときに開いていた画面。ここにだけ貼り付ける。 */
  readonly pane: Pane;
  readonly files: Item[];
  /** `files` のうち、済んだ数。送り終えたものと、送れなかったものがある。 */
  done: number;
  /** 記録を除けなかったので、人に聞くもの。ほかを送り終えてから、まとめて聞く。 */
  readonly held: Item[];
  /** 端末に貼り付けた数。 */
  sent: number;
  started: boolean;
  /** core が、どれか 1 つでも受け取り始めた。 */
  begun: boolean;
  /** 今送っているものを、置くように core に頼んだ。答えがなくても、置かれているかもしれない。 */
  landing: boolean;
  /** 送り始めたときか、最後に貼り付けたときの `Pane.entered`。増えていれば、人がそのあとに打っている。 */
  entered: number;
  readonly failures: Failure[];
  readonly aborting: AbortController;
};

/**
 * 選んだファイルを、端末 1 つのそばに 1 つずつ置き、その場所を貼り付ける。端末ごとに 1 つあり、ほかの端末には送らない。
 * 同じものを 2 度送らない。core が受け取り始めてから切れたら、人が決めるまで送り直さない。
 * 端末が見えなくなっても残り、送れなかったことを伝え、開き直したときに送り直せる。
 */
export class FileSender {
  /** 今この端末を写している画面。見えていなければ null。 */
  #pane: Pane | null = null;
  readonly #state = new Store<Sending>({ kind: "idle" });
  #batch: Batch | null = null;

  /** `pane` は、この端末を写す画面。捨てるまで、そこに貼り付ける。 */
  bind(pane: Pane): void {
    this.#pane = pane;
    const unwatch = pane.state.subscribe(({ kind }) => {
      if (kind === "closed") {
        unwatch();
        if (this.#pane === pane) this.#pane = null;
      }
      this.#follow();
    });
    this.#follow();
  }

  get state(): Readable<Sending> {
    return this.#state;
  }

  /** つながるのを待っている間は、含まない。 */
  get isSending(): boolean {
    return this.#batch?.started ?? false;
  }

  /** 送っている途中なら、続きに足す。選ぶ間に端末が見えなくなっていたら、送らずに、そう伝える。 */
  send(files: readonly Picked[]): void {
    if (files.length === 0) return;
    const batch = this.#batch;
    const state = this.#state.get();
    if (!batch) {
      this.#start(files);
    } else {
      batch.files.push(...files);
      if (state.kind === "sending") return this.#state.set({ ...state, total: batch.files.length });
      this.#wait(batch);
      this.#follow();
    }
  }

  /** 記録を除けないものを、そのまま送るか、送らないか。`asking` のときに、人が決める。 */
  decide(sends: boolean): void {
    const batch = this.#batch;
    if (!batch || this.#state.get().kind !== "asking") return;
    const held = batch.held.splice(0);
    if (!sends) return this.#finish(batch);
    batch.files.push(...held.map((item) => ({ ...item, agreed: true }) as const));
    this.#wait(batch);
    this.#follow();
  }

  /** 送っていないものを、もう一度送る。 */
  retry(): void {
    const state = this.#state.get();
    if (state.kind !== "failed" || !state.retriable) return;
    this.#start(
      state.failures.flatMap(({ again }) => again ?? []),
      state.failures.filter(({ again }) => again === null),
    );
  }

  /** 人がやめた。送り終えたものは、端末に残る。 */
  cancel(): void {
    this.#batch?.aborting.abort();
    this.#batch = null;
    this.#state.set({ kind: "idle" });
  }

  /** `failures` は、前に送れなかったもののうち、今度も送らないもの。 */
  #start(files: readonly Item[], failures: readonly Failure[] = []): void {
    const pane = this.#pane;
    if (!pane) return this.#fail(0, [...failures, ...files.map((item) => unsent("left", item))]);
    this.#wait({
      pane,
      files: [...files],
      done: 0,
      held: [],
      sent: 0,
      started: false,
      begun: false,
      landing: false,
      entered: pane.entered,
      failures: [...failures],
      aborting: new AbortController(),
    });
    this.#follow();
  }

  #wait(batch: Batch): void {
    this.#batch = batch;
    this.#state.set({ kind: "waiting", total: batch.files.length });
  }

  /** 端末の様子に合わせて、送り始めるか、残りをやめる。 */
  #follow(): void {
    const batch = this.#batch;
    if (!batch) return this.#followFailed();
    const { kind } = batch.pane.state.get();
    if (kind === "closed") this.#interrupt(batch, "left");
    else if (kind === "ended" || kind === "refused") this.#interrupt(batch, "ended");
    else if (kind !== "open" && batch.started) this.#disconnect(batch);
    else if (kind === "open" && !batch.started && batch.done < batch.files.length) void this.#run(batch);
  }

  #followFailed(): void {
    const state = this.#state.get();
    if (state.kind !== "failed") return;
    const retriable = this.#canRetry(state.failures);
    if (retriable !== state.retriable) this.#state.set({ ...state, retriable });
  }

  #canRetry(failures: readonly Failure[]): boolean {
    if (!this.#pane || ["ended", "refused"].includes(this.#pane.state.get().kind)) return false;
    return failures.some(({ again }) => again !== null);
  }

  async #run(batch: Batch): Promise<void> {
    batch.started = true;
    for (;;) {
      const item = batch.files[batch.done];
      if (!item) return batch.held.length > 0 ? this.#ask(batch) : this.#finish(batch);
      const result = await this.#sendOne(batch, item);
      // 途中でやめた。
      if (batch !== this.#batch) return;
      if (result === "held") {
        batch.held.push(...batch.files.splice(batch.done, 1));
        continue;
      }
      batch.done++;
      if (result === "sent") batch.sent++;
      else batch.failures.push(result);
    }
  }

  #ask(batch: Batch): void {
    batch.started = false;
    batch.begun = false;
    batch.landing = false;
    this.#state.set({ kind: "asking", names: batch.held.map(({ file }) => file.name) });
  }

  async #sendOne(batch: Batch, item: Item): Promise<Failure | "sent" | "held"> {
    const { pane } = batch;
    const { name } = item.file;
    batch.landing = false;
    const show = (progress: number | null) => {
      if (batch !== this.#batch) return;
      this.#state.set({ kind: "sending", index: batch.done + 1, total: batch.files.length, progress });
    };
    show(null);
    const prepared = await prepare(item, new Date());
    if (batch !== this.#batch) return "held";
    if (prepared.kind === "refused") return { name, again: null, why: prepared.why };
    if (prepared.keepsRecords && !item.agreed) return "held";
    try {
      const machine = pane.target.machine.state.get();
      if (machine.kind !== "online") throw new DisconnectedError("Not connected to the machine");
      const path = await machine.connection.put({
        terminal: pane.target.address,
        name: prepared.name,
        bytes: prepared.bytes,
        signal: batch.aborting.signal,
        onProgress: (received) => show(received / prepared.bytes.length),
        onStep(step) {
          batch.begun = true;
          batch.landing = step === "landing";
        },
      });
      if (batch === this.#batch && path !== null) {
        // 送る間に打った文字に、パスが続いて付かないようにする。
        pane.paste(pathToPaste(path), pane.entered === batch.entered ? "" : " ");
        batch.entered = pane.entered;
      }
      return "sent";
    } catch (error) {
      const gone = error instanceof HcError && (error.kind === "finished" || error.kind === "not_found");
      if (gone) this.#interrupt(batch, "ended");
      else if (error instanceof DisconnectedError) this.#disconnect(batch);
      // core の先のマシンに送ったときは、断られても、置かれていることがある。
      const again = batch.landing ? null : item;
      return { name, again, why: "refused", message: error instanceof Error ? error.message : String(error) };
    }
  }

  /** 選んでいる間に黙って切れていると、送り始めてからわかる。何も届いていなければ、つながるのを待って送る。 */
  #disconnect(batch: Batch): void {
    if (batch !== this.#batch) return;
    if (batch.begun) return this.#interrupt(batch, "disconnected");
    batch.aborting.abort();
    // 別のオブジェクトにすると、前に送り始めたほうは、そこで終わる。
    this.#wait({ ...batch, started: false, aborting: new AbortController() });
  }

  #interrupt(batch: Batch, why: Interruption): void {
    if (batch !== this.#batch) return;
    batch.aborting.abort();
    const rest = [...batch.files.slice(batch.done), ...batch.held].map((item) => unsent(why, item));
    const [current] = rest;
    if (batch.landing && current && why !== "ended") rest[0] = { name: current.name, again: null, why: "uncertain" };
    batch.failures.push(...rest);
    this.#finish(batch);
  }

  #finish({ failures, sent }: Batch): void {
    this.#batch = null;
    if (failures.length > 0) this.#fail(sent, failures);
    else this.#state.set({ kind: "idle" });
  }

  #fail(sent: number, failures: readonly Failure[]): void {
    this.#state.set({ kind: "failed", sent, failures, retriable: this.#canRetry(failures) });
  }
}

/** 送る前か、途中でやめたので、端末のそばにないもの。 */
function unsent(why: Interruption, item: Item): Failure {
  return { name: item.file.name, again: why === "ended" ? null : item, why };
}
