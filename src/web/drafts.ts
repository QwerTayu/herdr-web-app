import { Store } from "./store.ts";

/** 入力欄と、端末ごとの書きかけの文。ページの中だけに持ち、画面と一緒に捨てる。 */
export class Drafts {
  /** 入力欄を出しているか。端末ごとに変えると、端末を移るたびに画面の高さが変わる。 */
  readonly shown = new Store(false);
  readonly #texts = new Map<string, string>();

  /** `key` は端末の `Pane.key`。書きかけがなければ空。 */
  read(key: string): string {
    return this.#texts.get(key) ?? "";
  }

  write(key: string, text: string): void {
    this.#texts.set(key, text);
  }

  clear(): void {
    this.#texts.clear();
  }
}
