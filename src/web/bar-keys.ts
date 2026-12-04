import { type Arrow, encodeKey, encodeText, type Modifiers, type NamedKey } from "./keys.ts";
import type { Screen } from "./screen.ts";
import { type Readable, Store } from "./store.ts";

/** 矢印を押したままにして、繰り返し始めるまでと、繰り返す間。 */
const REPEAT_DELAY_MS = 400;
const REPEAT_MS = 70;

const NONE: Modifiers = { ctrl: false, alt: false };

const PAGES: Partial<Readonly<Record<NamedKey, number>>> = { pageUp: -1, pageDown: 1 };

/** 帯のキー。Ctrl と Alt は、押しておくと、次に押すキーか、次に打つ 1 文字に付く。 */
export class BarKeys {
  readonly #screen: Pick<Screen, "modes" | "scrollHistory">;
  /** 端末に送る。つながっていなければ false。 */
  readonly #send: (text: string) => boolean;
  readonly #modifiers = new Store(NONE);
  #stopHolding = () => {};

  constructor(screen: Pick<Screen, "modes" | "scrollHistory">, send: (text: string) => boolean) {
    this.#screen = screen;
    this.#send = send;
  }

  get modifiers(): Readable<Modifiers> {
    return this.#modifiers;
  }

  toggle(modifier: keyof Modifiers): void {
    const now = this.#modifiers.get();
    this.#modifiers.set({ ...now, [modifier]: !now[modifier] });
  }

  press(key: NamedKey): void {
    this.#press(key, this.#takeModifiers());
  }

  /** Ctrl と 1 文字を 1 度に押す。`c` なら Ctrl+C。 */
  pressControl(character: string): void {
    this.#send(encodeText(character, { ...this.#takeModifiers(), ctrl: true }));
  }

  /** 矢印を押したままにする。Ctrl と Alt は、離すまで付く。返した関数を呼ぶか、送れなくなるか、端末が替わると止まる。 */
  hold(key: Arrow): () => void {
    this.#stopHolding();
    const modifiers = this.#takeModifiers();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const pressThenWait = (ms: number) => {
      if (this.#press(key, modifiers)) timer = setTimeout(pressThenWait, ms, REPEAT_MS);
    };
    pressThenWait(REPEAT_DELAY_MS);
    this.#stopHolding = () => clearTimeout(timer);
    return this.#stopHolding;
  }

  /** ソフトキーボードや IME で打った。 */
  type(text: string): void {
    // マウスの報告や矢印。Ctrl と Alt は、次の文字のために残す。
    this.#send(text.startsWith("\x1b") ? text : encodeText(text, this.#takeModifiers()));
  }

  /** 端末が替わる。押してあるものを、次の端末に持ち込まない。 */
  reset(): void {
    this.#stopHolding();
    this.#modifiers.set(NONE);
  }

  #takeModifiers(): Modifiers {
    const modifiers = this.#modifiers.get();
    this.#modifiers.set(NONE);
    return modifiers;
  }

  #press(key: NamedKey, modifiers: Modifiers): boolean {
    // シェルは、この 2 つを使わない。指でなぞったときと同じく、前の行を見せる。Ctrl か Alt を付ければ、プログラムに届く。
    const pages = modifiers.ctrl || modifiers.alt ? undefined : PAGES[key];
    if (pages && this.#screen.scrollHistory(pages)) return true;
    return this.#send(encodeKey(key, modifiers, this.#screen.modes.applicationCursor));
  }
}
