import { encodeKey, encodeText, type Modifiers, type NamedKey } from "./keys.ts";
import type { Screen } from "./screen.ts";
import { type Readable, Store } from "./store.ts";

/** 矢印や Backspace を押したままにして、繰り返し始めるまでと、繰り返す間。 */
const REPEAT_DELAY_MS = 400;
const REPEAT_MS = 70;

const NONE: Modifiers = { ctrl: false, alt: false };

const PAGES: Partial<Readonly<Record<NamedKey, number>>> = { pageUp: -1, pageDown: 1 };

/** 帯のキー。Ctrl と Alt は、押しておくと、次に押すキーか、次に打つ 1 文字に付く。変換中に押すと、決まった文字のあとに付く。 */
export class BarKeys {
  readonly #screen: Pick<Screen, "modes" | "scrollHistory" | "typedOutside">;
  /** 端末に送る。つながっていなければ false。 */
  readonly #send: (text: string) => boolean;
  /** 変換中なら、文字が決まるのを待って呼ぶ。待つ間に端末が替わったら、呼ばない。 */
  readonly #afterComposing: (act: () => void) => void;
  readonly #modifiers = new Store(NONE);
  #stopHolding = () => {};

  constructor(
    screen: Pick<Screen, "modes" | "scrollHistory" | "typedOutside">,
    send: (text: string) => boolean,
    afterComposing: (act: () => void) => void,
  ) {
    this.#screen = screen;
    this.#send = send;
    this.#afterComposing = afterComposing;
  }

  get modifiers(): Readable<Modifiers> {
    return this.#modifiers;
  }

  toggle(modifier: keyof Modifiers): void {
    this.#afterComposing(() => {
      const now = this.#modifiers.get();
      this.#modifiers.set({ ...now, [modifier]: !now[modifier] });
    });
  }

  press(key: NamedKey): void {
    this.#afterComposing(() => this.#press(key, this.#takeModifiers()));
  }

  /** Ctrl と 1 文字を 1 度に押す。`c` なら Ctrl+C。 */
  pressControl(character: string): void {
    this.#afterComposing(() => this.#sendKey(encodeText(character, { ...this.#takeModifiers(), ctrl: true })));
  }

  /** 矢印や Backspace を押したままにする。Ctrl と Alt は、離すまで付く。返した関数を呼ぶか、送れなくなるか、端末が替わると止まる。 */
  hold(key: NamedKey): () => void {
    this.#stopHolding();
    let held = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    this.#stopHolding = () => {
      held = false;
      clearTimeout(timer);
    };
    this.#afterComposing(() => {
      const modifiers = this.#takeModifiers();
      const pressThenWait = (ms: number) => {
        if (this.#press(key, modifiers) && held) timer = setTimeout(pressThenWait, ms, REPEAT_MS);
      };
      pressThenWait(REPEAT_DELAY_MS);
    });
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
    return this.#sendKey(encodeKey(key, modifiers, this.#screen.modes.applicationCursor));
  }

  /** 帯のキーは、入力欄を通さずに端末に届く。 */
  #sendKey(text: string): boolean {
    this.#screen.typedOutside();
    return this.#send(text);
  }
}
