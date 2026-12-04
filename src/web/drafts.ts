import { Store } from "./store.ts";

/** 端末に入れたが、届いたかどうかわからない文。`returned` なら、空いていた欄に戻してある。 */
export type Uncertain = { readonly text: string; readonly returned: boolean };

/** 入力欄と、端末ごとの書きかけの文。`key` は端末の `Pane.key`。ページの中だけに持ち、画面と一緒に捨てる。 */
export class Drafts {
  /** 入力欄を出しているか。端末ごとに変えると、端末を移るたびに画面の高さが変わる。 */
  readonly shown = new Store(false);
  /** 端末ごと。見えなくなっても、人が閉じるか、次の文を入れるまで残る。 */
  readonly uncertain = new Store<ReadonlyMap<string, Uncertain>>(new Map());
  #texts = new Map<string, string>();

  /** 書きかけがなければ空。 */
  read(key: string): string {
    return this.#texts.get(key) ?? "";
  }

  write(key: string, text: string): void {
    this.#texts.set(key, text);
  }

  /**
   * 欄の文を端末に入れたので、欄を空ける。`arrival` が、届いたかどうかで解決するまで控えておく。
   * 届いたかどうかわからなければ、欄が空いているときだけ戻す。2 度入らないように、自分では送り直さない。
   */
  async sent(key: string, text: string, arrival: Promise<boolean>): Promise<void> {
    const texts = this.#texts;
    this.write(key, "");
    this.dismiss(key);
    const arrived = await arrival;
    // 待つ間に `clear` で捨てたら、戻さない。
    if (arrived || texts !== this.#texts) return;
    // 続けて入れた文も届いていなければ、1 つにまとめる。
    const before = this.uncertain.get().get(key);
    const all = before ? `${before.text}\n${text}` : text;
    const returned = this.read(key) === (before?.returned ? before.text : "");
    if (returned) this.write(key, all);
    this.uncertain.set(new Map(this.uncertain.get()).set(key, { text: all, returned }));
  }

  /** 届いたかどうかわからない文のことを、人がわかった。 */
  dismiss(key: string): void {
    const rest = new Map(this.uncertain.get());
    if (rest.delete(key)) this.uncertain.set(rest);
  }

  clear(): void {
    this.#texts = new Map();
    this.uncertain.set(new Map());
  }
}
