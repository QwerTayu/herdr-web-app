import {
  type CoreEvent,
  type ExecOptions,
  type ExecResult,
  HcConnection,
  HcError,
  LAYOUT_DOCUMENT,
  type RunOptions,
  type Terminal,
  type TerminalEvent,
} from "../protocol/index.ts";
import { type Barred, CLOSE, fetchMachines, Line } from "./hub.ts";
import { LayoutWatch, type MachineLayout } from "./layout-watch.ts";
import { type Readable, Store } from "./store.ts";
import { applyEvent } from "./terminals.ts";

export type MachineState =
  | { readonly kind: "connecting" }
  | { readonly kind: "online"; readonly connection: HcConnection }
  /** `retryAt`（1970 年からのミリ秒）に、自分でつなぎ直す。 */
  | { readonly kind: "waiting"; readonly retryAt: number; readonly reason: "unreachable" | "dropped" }
  /** 画面が長く隠れているか、人の操作が長くないので、切ってある。人が戻ってきたら、自分でつなぎ直す。 */
  | { readonly kind: "paused"; readonly reason: RestReason }
  /** 人が直すまで、自分ではつなぎ直さない。 */
  | { readonly kind: "stopped"; readonly reason: StopReason };

/** 休ませたわけ。`hidden` は画面が隠れていたから、`idle` は人の操作がなかったから。 */
export type RestReason = "hidden" | "idle";

export type StopReason =
  | "hostKeyMismatch"
  | "loginRefused"
  /** Hub の設定のうち、つなぐときに初めて使うものが間違っている。 */
  | "misconfigured"
  /** マシンの herdr-core が、この画面の話し方を知らない。 */
  | "unsupportedCore";

/** hello の返事までに待つ時間。Hub が SSH でログインする時間を含む。 */
const CONNECT_LIMIT_MS = 20_000;
/** core は、ほかに何もなくても 15 秒ごとに何か送ってくる。これだけ黙ったら、切れている。 */
const SILENCE_LIMIT_MS = 45_000;
const PING_MS = 30_000;
/** 画面に戻ったとき、開いたままに見える接続がこれだけの間に答えなければ、切れている。 */
const WAKE_LIMIT_MS = 4_000;
const CHECK_MS = 5_000;
/** これだけ続いた接続が切れたら、失敗が続いたとは数えない。 */
const STABLE_MS = 30_000;
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 30_000;

/** 失敗が続くほど長く待つ。同時に切れた画面が揃ってつなぎ直さないように、後ろの半分をばらけさせる。 */
export function retryDelay(failures: number): number {
  const limit = Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** failures);
  return (limit * (1 + Math.random())) / 2;
}

/** マシン 1 台との接続と、その端末の一覧と並び。切れたら自分でつなぎ直す。ほかのマシンとは関わらない。 */
export class Machine {
  readonly name: string;
  readonly #barred: (why: Barred) => void;
  readonly #state = new Store<MachineState>({ kind: "connecting" });
  #listed = false;

  get listed(): boolean {
    return this.#listed;
  }

  readonly #terminals = new Store<readonly Terminal[]>([]);
  readonly #layout = new Store<MachineLayout | null>(null);
  readonly #listeners = new Set<(event: TerminalEvent) => void>();

  /** 今使っている通り道。前の通り道から遅れて届いたものは、すべて捨てる。 */
  #line: Line | null = null;
  /** 今の状態の間だけ動くもの。 */
  #timers: ReturnType<typeof setTimeout>[] = [];
  #failures = 0;

  /** Hub に入れてもらえなくなったら、つなぎ直すのをやめて `barred` を呼ぶ。呼ばれた側が、この Machine を捨てる。 */
  constructor(name: string, barred: (why: Barred) => void) {
    this.name = name;
    this.#barred = barred;
    this.#connect();
  }

  get state(): Readable<MachineState> {
    return this.#state;
  }

  /** 切れている間は、切れる前の一覧のまま。 */
  get terminals(): Readable<readonly Terminal[]> {
    return this.#terminals;
  }

  /** まだ読めていなければ null。アプリを動かしたことのないマシンなら、space がない。切れている間は、切れる前のまま。 */
  get layout(): Readable<MachineLayout | null> {
    return this.#layout;
  }

  /** 一覧に起きたことを、`terminals` が変わったあとに知らせる。 */
  onEvent(listener: (event: TerminalEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  /** そのマシンで、端末なしにプログラムを動かす。つながっていなければ断る。 */
  exec(argv: readonly string[], options?: ExecOptions): Promise<ExecResult> {
    const state = this.#state.get();
    if (state.kind !== "online") return Promise.reject(new OfflineError(this.name));
    return state.connection.exec(argv, options);
  }

  /** そのマシンの端末に、ラベルを書く。つながっていなければ断る。 */
  label(terminal: string, labels: Readonly<Record<string, string>>): Promise<void> {
    const state = this.#state.get();
    if (state.kind !== "online") return Promise.reject(new OfflineError(this.name));
    return state.connection.label(terminal, labels);
  }

  /** そのマシンで、端末を始める。つながっていなければ断る。 */
  run(options: RunOptions): Promise<Terminal> {
    const state = this.#state.get();
    if (state.kind !== "online") return Promise.reject(new OfflineError(this.name));
    return state.connection.run(options);
  }

  /** 人が「今すぐ」を選んだ。止まっていても、つなぎ直す。 */
  retry(): void {
    if (this.#state.get().kind === "online") return;
    this.#failures = 0;
    this.#connect();
  }

  /** 画面に戻ったか、ネットワークが戻った。 */
  wake(): void {
    const state = this.#state.get();
    const line = this.#line;
    if (state.kind === "waiting") return this.retry();
    // 隠れたままでも、ネットワークが戻ると呼ばれる。
    if (state.kind === "paused" && document.visibilityState === "visible") return this.retry();
    if (!line) return;
    // ページが止まっていた間の接続は、開いたままに見えても、切れていることがある。
    const wokeAt = Date.now();
    const limit = state.kind === "online" ? SILENCE_LIMIT_MS : WAKE_LIMIT_MS;
    if (wokeAt - line.lastHeardAt >= limit) return this.#connect();
    // 大きなファイルを 1 度に送っていると、答えはその後ろに並ぶ。切れていれば、SILENCE_LIMIT_MS でわかる。
    if (state.kind !== "online" || state.connection.isClogged) return;
    ping(state.connection);
    setTimeout(() => {
      if (line === this.#line && line.lastHeardAt < wokeAt) this.#connect();
    }, WAKE_LIMIT_MS);
  }

  /** 今の接続で返事が来たか。来たなら、それより前に core で起きたことは、もう `terminals` に入っている。 */
  async answers(): Promise<boolean> {
    const state = this.#state.get();
    if (state.kind !== "online") return false;
    return state.connection.call("server.status").then(
      () => true,
      () => false,
    );
  }

  /** 誰も見ていない。人が戻ってきて `wake` が呼ばれるまで、つなぎ直しもしない。 */
  pause(reason: RestReason): void {
    const { kind } = this.#state.get();
    if (kind === "paused" || kind === "stopped") return;
    this.#release();
    this.#state.set({ kind: "paused", reason });
  }

  dispose(): void {
    this.#release();
  }

  #connect(): void {
    this.#release();
    const line = new Line(this.name);
    this.#line = line;
    this.#state.set({ kind: "connecting" });
    this.#every(CHECK_MS, () => {
      const limit = this.#state.get().kind === "online" ? SILENCE_LIMIT_MS : CONNECT_LIMIT_MS;
      if (Date.now() - line.lastHeardAt >= limit) this.#fail(line, null);
    });
    void this.#run(line);
  }

  async #run(line: Line): Promise<void> {
    try {
      await line.opened;
      const connection = await HcConnection.open(line);
      if (line !== this.#line) return connection.close();

      const layout = new LayoutWatch(connection, this.#layout.get(), (layout) => {
        // 切れると、読みかけのものは断られて、ここに来る。
        if (line === this.#line) this.#layout.set(layout);
      });
      // 購読できなければ一覧が黙って古くなるので、接続ごとやり直す。
      connection.subscribe((event) => this.#receive(event, layout)).catch(() => connection.close());
      this.#every(PING_MS, () => ping(connection));
      this.#timers.push(
        setTimeout(() => {
          this.#failures = 0;
        }, STABLE_MS),
      );
      this.#state.set({ kind: "online", connection });
      throw await connection.closed;
    } catch (error) {
      this.#fail(line, error);
    }
  }

  #receive(event: CoreEvent, layout: LayoutWatch): void {
    if (event.kind === "document") {
      // ほかのマシンの並びは、そのマシンとの接続で読む。
      if (event.name === LAYOUT_DOCUMENT && event.machine === null) void layout.refresh();
      return;
    }
    if (event.kind === "snapshot") {
      this.#listed = true;
      void layout.refresh();
    }
    this.#terminals.set(applyEvent(this.#terminals.get(), event));
    for (const listener of [...this.#listeners]) listener(event);
  }

  #fail(line: Line, error: unknown): void {
    if (line !== this.#line) return;
    this.#release();

    if (line.closeCode === CLOSE.hostKeyMismatch) return this.#stop("hostKeyMismatch");
    if (line.closeCode === CLOSE.loginRefused) return this.#stop("loginRefused");
    if (line.closeCode === CLOSE.misconfigured) return this.#stop("misconfigured");
    if (error instanceof HcError) return this.#stop("unsupportedCore");

    const delay = retryDelay(this.#failures++);
    this.#timers.push(setTimeout(() => this.#connect(), delay));
    const reason = line.closeCode === CLOSE.unreachable ? "unreachable" : "dropped";
    this.#state.set({ kind: "waiting", retryAt: Date.now() + delay, reason });
    if (!line.hasOpened) void this.#askWhyRefused();
  }

  /** 断られた理由はブラウザの WebSocket からは見えないので、別に聞く。 */
  async #askWhyRefused(): Promise<void> {
    const reply = await fetchMachines().catch(() => null);
    const { kind } = this.#state.get();
    if (reply === null || reply.kind === "ok" || kind === "online" || kind === "stopped") return;
    this.#release();
    this.#barred(reply);
  }

  #stop(reason: StopReason): void {
    this.#state.set({ kind: "stopped", reason });
  }

  #every(ms: number, run: () => void): void {
    this.#timers.push(setInterval(run, ms));
  }

  /**
   * 今の通り道とタイマーを手放す。通じなくなった WebSocket は、close を呼んでもなかなか閉じない。
   * 接続のほうも閉じて、つないでいる端末に切れたことをすぐ伝え、遅れて届くものを捨てる。
   */
  #release(): void {
    this.#listed = false;
    for (const timer of this.#timers) clearTimeout(timer);
    this.#timers = [];
    const line = this.#line;
    this.#line = null;
    const state = this.#state.get();
    if (state.kind === "online") state.connection.close();
    line?.close();
  }
}

/** マシンとつながっていないので、頼めなかった。 */
export class OfflineError extends Error {
  override readonly name = "OfflineError";

  constructor(machine: string) {
    super(`Not connected to ${machine}.`);
  }
}

/** 答えの中身は使わない。届いたことは `Line.lastHeardAt` に、切れたことは接続の `closed` に出る。 */
function ping(connection: HcConnection): void {
  connection.call("server.status").catch(() => {});
}
