import type { Target } from "./pane.ts";
import { Store } from "./store.ts";

const keyOf = ({ machine, address }: Target) => JSON.stringify([machine.name, address]);

/** 入力欄と、端末ごとの書きかけの文。ページの中だけに持ち、画面と一緒に捨てる。 */
export class Drafts {
  /** 入力欄を出しているか。端末ごとに変えると、端末を移るたびに画面の高さが変わる。 */
  readonly shown = new Store(false);
  readonly #texts = new Map<string, string>();

  /** その端末に書きかけた文。なければ空。 */
  read(target: Target): string {
    return this.#texts.get(keyOf(target)) ?? "";
  }

  write(target: Target, text: string): void {
    this.#texts.set(keyOf(target), text);
  }

  clear(): void {
    this.#texts.clear();
  }
}
