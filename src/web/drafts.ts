import type { Target } from "./pane.ts";
import { Store } from "./store.ts";

export const keyOf = ({ machine, address }: Target) => JSON.stringify([machine.name, address]);

/** 端末に入れたが、届いたかどうかわからない文。`returned` なら、空いていた欄に戻してある。 */
export type Uncertain = { readonly text: string; readonly returned: boolean };

/** 入力欄と、端末ごとの書きかけの文。ページの中だけに持ち、画面と一緒に捨てる。 */
export class Drafts {
  /** 入力欄を出しているか。端末ごとに変えると、端末を移るたびに画面の高さが変わる。 */
  readonly shown = new Store(false);
  /** `keyOf` の端末ごと。人が閉じるか、次の文を入れるまで残る。 */
  readonly uncertain = new Store<ReadonlyMap<string, Uncertain>>(new Map());
  #texts = new Map<string, string>();

  /** その端末に書きかけた文。なければ空。 */
  read(target: Target): string {
    return this.#texts.get(keyOf(target)) ?? "";
  }

  write(target: Target, text: string): void {
    this.#texts.set(keyOf(target), text);
  }

  /**
   * 欄の文を端末に入れたので、欄を空ける。`arrival` が、届いたかどうかで解決するまで控えておく。
   * 届いたかどうかわからなければ、欄が空いているときだけ戻す。2 度入らないように、自分では送り直さない。
   */
  async sent(target: Target, text: string, arrival: Promise<boolean>): Promise<void> {
    const texts = this.#texts;
    this.write(target, "");
    this.dismiss(target);
    const arrived = await arrival;
    // 待つ間に `clear` で捨てたら、戻さない。
    if (arrived || texts !== this.#texts) return;
    // 続けて入れた文も届いていなければ、1 つにまとめる。
    const before = this.uncertain.get().get(keyOf(target));
    const all = before ? `${before.text}\n${text}` : text;
    const returned = this.read(target) === (before?.returned ? before.text : "");
    if (returned) this.write(target, all);
    this.uncertain.set(new Map(this.uncertain.get()).set(keyOf(target), { text: all, returned }));
  }

  /** 届いたかどうかわからない文のことを、人がわかった。 */
  dismiss(target: Target): void {
    const rest = new Map(this.uncertain.get());
    if (rest.delete(keyOf(target))) this.uncertain.set(rest);
  }

  clear(): void {
    this.#texts = new Map();
    this.uncertain.set(new Map());
  }
}
