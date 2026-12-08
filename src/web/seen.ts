// 見ている人に代わって、既読の印を端末のラベルに書く。
// Herdr アプリは、人が見た回を `herdr.seen` に書いて「完了」と「待機」を分ける（herdr-app の docs/labels.md）。
// ブラウザで見たことも、同じラベルに書く。書かないと、アプリでもブラウザでも「完了」のまま残る。

import { SEEN_LABEL } from "./layout.ts";

/** ラベルを書ける先。つながっていなければ断る。 */
type Labeller = { readonly label: (terminal: string, labels: Readonly<Record<string, string>>) => Promise<void> };

export type SeenTarget = {
  /** 端末の `Pane.key`。つなぎ直しても変わらない。 */
  readonly key: string;
  readonly machine: Labeller;
  /** そのマシンから見た住所。 */
  readonly address: string;
  /** 見た回。 */
  readonly turn: number;
};

const isHidden = () => typeof document !== "undefined" && document.hidden === true;

/** 見えている「完了」のエージェントに、既読の印を書く。書けたかどうかで、画面は変わらない。 */
export class SeenMarks {
  /** 書いた回。同じ回を何度も書かないため。 */
  readonly #written = new Map<string, number>();
  readonly #hidden: () => boolean;

  constructor(hidden: () => boolean = isHidden) {
    this.#hidden = hidden;
  }

  /** `targets` は、いま画面に出ていて、既読にする回がある端末。 */
  mark(targets: readonly SeenTarget[]): void {
    // 隠れている間に書くと、見ていない回を見たことにしてしまう。
    if (this.#hidden()) return;
    for (const { key, machine, address, turn } of targets) {
      if (this.#written.get(key) === turn) continue;
      this.#written.set(key, turn);
      // 書けなくても、画面はそのまま。次に見直したときに書き直す。
      machine.label(address, { [SEEN_LABEL]: String(turn) }).catch(() => {
        if (this.#written.get(key) === turn) this.#written.delete(key);
      });
    }
  }
}
