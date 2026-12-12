// ほかの端末のエージェントが、入力を待ち始めたか、終えたことを、画面の隅の帯で知らせる。
// サイドバーの状態の印に足すもので、代わりではない。音も OS の通知も出さない。

import type { AgentStatus } from "./layout.ts";
import { type Readable, Store } from "./store.ts";

/** 知らせる状態。 */
export type AlertStatus = Extract<AgentStatus, "blocked" | "done">;

/** 知らせを決めるために、描き直すたびに渡す端末 1 つ。 */
export type Watched = {
  /** `ListedTerminal.key`。 */
  readonly key: string;
  readonly status: AgentStatus | null;
  /** その端末がある space の名前。どのタブにもなければ null で、知らせない（押しても開く場所がない）。 */
  readonly space: string | null;
  /** エージェントが伝えた言葉。なければ空。 */
  readonly message: string;
};

export type Alert = {
  /** 出した順の番号。同じ端末でも、知らせ直すと替わる。 */
  readonly id: number;
  readonly key: string;
  readonly status: AlertStatus;
  readonly space: string;
  readonly message: string;
};

/** 「完了」の知らせが消えるまでのミリ秒。 */
export const DONE_MS = 8_000;

/** 知らせを止めておくわけ。指やポインターが帯の上にあるか、ページが隠れている。 */
export type Hold = "pointer" | "page";

const isAlerted = (status: AgentStatus | null): status is AlertStatus => status === "blocked" || status === "done";

/**
 * 見ていない端末が「入力待ち」か「完了」に変わったら、知らせを足す。古い順に並べる。
 *
 * - 「完了」は `DONE_MS` で消える。止めている間（帯の上にいる、ページが隠れている）は数えず、止めるのをやめてから数え直す。
 * - 「入力待ち」は、× で消すか、その端末を見るまで残る。
 * - その端末を見たか、状態がもう知らせたものでなくなったら（ほかで見た、作業に戻った）、消す。
 * - 初めて見た端末は、前の状態がわからないので知らせない。開いたときにもう待っていたものは、印だけで足りる。
 */
export class Alerts {
  readonly #state = new Store<readonly Alert[]>([]);
  /** 端末ごとの、前に見た状態。マシンが切れて一覧から消えても覚えておき、つなぎ直したときに変わっていれば知らせる。 */
  readonly #last = new Map<string, AgentStatus | null>();
  readonly #holds = new Set<Hold>();
  readonly #timers = new Map<number, ReturnType<typeof setTimeout>>();
  readonly #doneMs: number;
  #next = 1;

  constructor(doneMs = DONE_MS) {
    this.#doneMs = doneMs;
  }

  get state(): Readable<readonly Alert[]> {
    return this.#state;
  }

  /** 描き直すたびに呼ぶ。`viewing` は、いま画面に出ている端末の `key`。 */
  follow(watched: readonly Watched[], viewing: ReadonlySet<string>): void {
    const current = new Map(watched.map((each) => [each.key, each]));
    let alerts = this.#state
      .get()
      .filter(({ key, status }) => !viewing.has(key) && current.get(key)?.status === status);
    for (const { key, status, space, message } of watched) {
      const known = this.#last.has(key);
      const last = this.#last.get(key);
      this.#last.set(key, status);
      if (!known || last === status || !isAlerted(status) || space === null || viewing.has(key)) continue;
      alerts = [...alerts.filter((alert) => alert.key !== key), { id: this.#next++, key, status, space, message }];
    }
    this.#show(alerts);
  }

  /** 人が × で消した。 */
  dismiss(id: number): void {
    this.#show(this.#state.get().filter((alert) => alert.id !== id));
  }

  /** 止めるわけが始まったか、終わった。全部終わったら、「完了」の知らせを数え直す。 */
  hold(why: Hold, on: boolean): void {
    if (on === this.#holds.has(why)) return;
    if (on) this.#holds.add(why);
    else this.#holds.delete(why);
    if (on) this.#stopTimers();
    else this.#startTimers();
  }

  dispose(): void {
    this.#stopTimers();
  }

  #show(alerts: readonly Alert[]): void {
    const before = this.#state.get();
    const same = alerts.length === before.length && alerts.every((alert, i) => alert === before[i]);
    if (same) return;
    // 消えた帯の上にいたポインターは、離れたと知らされない。
    if (alerts.length === 0) this.#holds.delete("pointer");
    const ids = new Set(alerts.map(({ id }) => id));
    for (const [id, timer] of this.#timers) {
      if (ids.has(id)) continue;
      clearTimeout(timer);
      this.#timers.delete(id);
    }
    this.#state.set(alerts);
    this.#startTimers();
  }

  #startTimers(): void {
    if (this.#holds.size > 0) return;
    for (const { id, status } of this.#state.get()) {
      if (status !== "done" || this.#timers.has(id)) continue;
      this.#timers.set(
        id,
        setTimeout(() => {
          this.#timers.delete(id);
          this.dismiss(id);
        }, this.#doneMs),
      );
    }
  }

  #stopTimers(): void {
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
  }
}
