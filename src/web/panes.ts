import { Drafts } from "./drafts.ts";
import type { Machine } from "./machine.ts";
import { Pane, type Target } from "./pane.ts";
import type { Screen, ScreenInput } from "./screen.ts";
import { FileSender } from "./sending.ts";
import { type Readable, Store } from "./store.ts";

/** 端末の見分け（`Pane.key`）と、今開くならどの道か。 */
export type Wanted = ReadonlyMap<string, Target>;

/**
 * いま見えている端末と、打つ先。見えている端末にだけつなぎ、見えなくなったら、つなぐのをやめて画面も捨てる。
 *
 * 端末ごとに `Pane` が 1 つあり、それぞれが自分の端末にだけ送る。打つ先を替えるのは、どの `Pane` を使うかを替えること。
 * 見えなくなっても残すのは、書きかけの文と、送れなかったファイルだけ。どちらも端末ごとに持つ。
 */
export class Panes {
  readonly #onFocus: (key: string) => void;
  readonly #createScreen: ((input: ScreenInput) => Screen) | undefined;
  readonly #drafts = new Drafts();
  readonly #senders = new Map<string, FileSender>();
  readonly #sendingTo = new Store<ReadonlySet<Machine>>(new Set());
  readonly #left = new Store<readonly FileSender[]>([]);
  #shown: ReadonlyMap<string, Pane> = new Map();
  #active: Pane | null = null;

  /** `onFocus` は、見えている端末に打てるようになったとき。打つ先にするには、`show` を呼ぶ。 */
  constructor(onFocus: (key: string) => void, createScreen?: (input: ScreenInput) => Screen) {
    this.#onFocus = onFocus;
    this.#createScreen = createScreen;
  }

  get shown(): ReadonlyMap<string, Pane> {
    return this.#shown;
  }

  get active(): Pane | null {
    return this.#active;
  }

  /** ファイルを送っているマシン。 */
  get sendingTo(): Readable<ReadonlySet<Machine>> {
    return this.#sendingTo;
  }

  /** 見えなくなった端末に、送れなかったファイル。 */
  get left(): Readable<readonly FileSender[]> {
    return this.#left;
  }

  /** 見せる端末と、打つ先を決める。もう見えている端末は、道が変わっても、そのまま使い続ける。 */
  show(wanted: Wanted, active: string | null): void {
    const before = this.#shown;
    this.#shown = new Map([...wanted].map(([key, target]) => [key, before.get(key) ?? this.#open(key, target)]));
    const next = active === null ? null : (this.#shown.get(active) ?? null);
    if (next !== this.#active) {
      this.#active?.setActive(false);
      next?.setActive(true);
      this.#active = next;
    }
    for (const [key, pane] of before) if (!this.#shown.has(key)) pane.close();
    this.#review();
  }

  /** 見るのをやめて、書きかけの文も、送っていないファイルも捨てる。 */
  dispose(): void {
    this.show(new Map(), null);
    this.#drafts.clear();
    for (const sender of this.#senders.values()) sender.cancel();
  }

  #open(key: string, target: Target): Pane {
    const files = this.#senders.get(key) ?? this.#createSender(key);
    return new Pane(key, target, { drafts: this.#drafts, files, onFocus: () => this.#onFocus(key) }, this.#createScreen);
  }

  #createSender(key: string): FileSender {
    const sender = new FileSender();
    this.#senders.set(key, sender);
    sender.state.subscribe(() => this.#review());
    return sender;
  }

  #review(): void {
    const isLeft = ([key, sender]: readonly [string, FileSender]) => !this.#shown.has(key) && sender.state.get().kind !== "idle";
    const left = [...this.#senders].filter(isLeft).map(([, sender]) => sender);
    if (left.length > 0 || this.#left.get().length > 0) this.#left.set(left);
    const sending = [...this.#shown.values()].filter(({ files }) => files.isSending);
    this.#sendingTo.set(new Set(sending.map(({ target }) => target.machine)));
  }
}
