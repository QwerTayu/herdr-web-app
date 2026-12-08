import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { Terminal as Xterm } from "@xterm/xterm";
import type { AttachStream, Display } from "../protocol/index.ts";
import { pastedFiles } from "./clipboard.ts";
import { afterComposing } from "./composition.ts";
import type { Picked } from "./prepare.ts";
import "./screen.css";
import { type BufferLink, findLinkAtCell, findLinksInBuffer } from "./terminal-links.ts";
import { takeTypedText } from "./typed-text.ts";

export type Size = { readonly cols: number; readonly rows: number };

/** 人が画面にしたこと。 */
export interface ScreenInput {
  /** 端末を押した。フォーカスは、ウィンドウを切り替えて戻っただけでも来るので、人が選んだ印にならない。 */
  pressed(): void;
  /** 人がこの端末を選んだか。選ぶまでは、マウスが上を通ったことを、プログラムに伝えない。 */
  isChosen(): boolean;
  /** キーや IME で打った。特別なキーは、端末に送る形の文字列になっている。 */
  typed(text: string): void;
  /** テキストではないバイト列を送る（古い形のマウスの報告）。 */
  typedBytes(bytes: Uint8Array): void;
  pasted(text: string): void;
  pastedFiles(files: readonly Picked[]): void;
  focused(focused: boolean): void;
  /** 今の表示の大きさに入る文字数が変わった。隠れていて測れなければ null。 */
  fitted(size: Size | null): void;
  /** 端末に出たパスを Cmd/Ctrl+クリックするか、指で長押しした。 */
  openPath?(rawPath: string): void;
}

/** Herdr アプリのテーマ dark-modern と同じ。 */
const THEME = {
  background: "#181818",
  foreground: "#cccccc",
  cursor: "#aeafad",
  cursorAccent: "#181818",
  selectionBackground: "#264f78",
  black: "#000000",
  red: "#cd3131",
  green: "#0dbc79",
  yellow: "#e5e510",
  blue: "#2472c8",
  magenta: "#bc3fbc",
  cyan: "#11a8cd",
  white: "#e5e5e5",
  brightBlack: "#666666",
  brightRed: "#f14c4c",
  brightGreen: "#23d18b",
  brightYellow: "#f5f543",
  brightBlue: "#3b8eea",
  brightMagenta: "#d670d6",
  brightCyan: "#29b8db",
  brightWhite: "#e5e5e5",
};

/** プログラムの色の問い合わせに、core がこの色で答える。 */
export const DISPLAY: Display = { fg: THEME.foreground, bg: THEME.background, cursor: THEME.cursor, cell: null };

/** 画面より前の行を、どれだけ遡れるか。つないだときに core からもらう行数も同じにする。 */
export const HISTORY_LINES = 1000;

const FONT_SIZE = 13;
/** 縮めるときの、いちばん小さい文字。読めなくても、どこで何が動いているかはわかる。 */
const MIN_FONT_SIZE = 2;

/** 途中で終わった制御の並びを打ち切り（CAN）、端末を初めの状態に戻す（RIS）。遡れる行も消える。 */
const RESET = "\x18\x1bc";

/** xterm は、フォーカスの報告（1004）を応答と同じ口から出す。 */
const FOCUS_REPORTS = ["\x1b[I", "\x1b[O"];

/** 窓の端をつまんでいる間などは、大きさが落ち着くのを待つ。 */
const FIT_DELAY_MS = 60;
/** 指でパスを長押ししたとみなす時間と、指が動いてよい距離。 */
const LONG_PRESS_MS = 500;
const LONG_PRESS_MOVE_PX = 10;

/** パスを開く修飾キーが押されているか。Mac は Cmd、ほかは Ctrl。 */
export function isLinkModifier(event: Pick<MouseEvent, "metaKey" | "ctrlKey" | "altKey">, platform = globalThis.navigator?.platform ?? ""): boolean {
  if (event.altKey) return false;
  return /^(Mac|iP)/.test(platform) ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}

/**
 * xterm の公開の API には、人の入力と、プログラムの問い合わせへの自動の応答を見分ける方法がない。
 * 中では、人の入力のときだけ `onData` の直前に `onUserInput` が呼ばれる。
 * package.json で版を固定し、screen.test.ts で確かめる。
 */
type XtermInternals = { readonly _core: { readonly coreService: { onUserInput(listener: () => void): unknown } } };

/**
 * iPad の Safari は、外付けキーボードの Ctrl+C と Ctrl+M を Enter、Ctrl+H を Backspace の番号で知らせ、そのとおりに入力欄を
 * 書き換える。xterm も番号だけを見るので、止めるつもりのコマンドが動く。文字のキーなら、その文字の番号に直す。
 */
function correctKeyCode(event: KeyboardEvent): void {
  if (!event.ctrlKey || event.keyCode >= 0x20 || !/^[a-z]$/i.test(event.key)) return;
  Object.defineProperty(event, "keyCode", { value: event.key.toUpperCase().charCodeAt(0) });
  event.preventDefault();
}

/** 端末を 1 つ写す画面。 */
export class Screen {
  readonly #input: ScreenInput;
  /** 打つ先でない端末は、上でホイールを回しても、プログラムに伝えない。打鍵と同じく、端末の大きさを変えてしまう。 */
  isActive = false;
  /** いつもの大きさの文字で、今の場所に入る文字数。隠れていて測れなければ null。 */
  #room: Size | null = null;
  #showsWhole = false;
  readonly #xterm = new Xterm({
    // Unicode の表を替える API に要る。
    allowProposedApi: true,
    fontFamily: 'Menlo, Consolas, "DejaVu Sans Mono", "Hiragino Sans", "Noto Sans CJK JP", monospace',
    fontSize: FONT_SIZE,
    scrollback: HISTORY_LINES,
    theme: THEME,
  });
  readonly #fit = new FitAddon();
  /** xterm が今読んでいるバイト列の出どころ。xterm は遅れて読むので、つなぎ直した直後は前のつながりのことがある。 */
  #source: AttachStream | null = null;

  constructor(input: ScreenInput) {
    this.#input = input;
    this.#xterm.loadAddon(this.#fit);
    // xterm の初めの表は、絵文字の多くを 1 桁に数える。core は 2 桁に数えるので、行の続きがずれる。
    this.#xterm.loadAddon(new Unicode11Addon());
    this.#xterm.unicode.activeVersion = "11";

    let byUser = false;
    (this.#xterm as unknown as XtermInternals)._core.coreService.onUserInput(() => {
      byUser = true;
    });
    this.#xterm.onData((data) => {
      const typed = byUser;
      byUser = false;
      if (typed) input.typed(data);
      // フォーカスは FOCUS のフレームで core に伝える。プログラムへの報告は core がする。
      else if (!FOCUS_REPORTS.includes(data)) this.#source?.reply(new TextEncoder().encode(data));
    });
    this.#xterm.onBinary((data) => input.typedBytes(Uint8Array.from(data, (char) => char.charCodeAt(0))));
    this.#registerPathLinks();
  }

  /** 端末の行からローカルのパスを見つけ、Mac は Cmd+クリック、ほかは Ctrl+クリックで開く。修飾キーなしは端末に任せる。 */
  #registerPathLinks(): void {
    this.#xterm.registerLinkProvider({
      provideLinks: (bufferLineNumber, callback) => {
        const links = findLinksInBuffer(this.#xterm.buffer.active, bufferLineNumber - 1);
        if (links.length === 0) return callback(undefined);
        callback(
          links.map((link) => ({
            range: { start: link.start, end: link.end },
            text: link.text,
            activate: (event) => {
              if (!isLinkModifier(event)) return;
              event.preventDefault();
              this.#input.openPath?.(link.path);
            },
          })),
        );
      },
    });
  }

  /** プログラムが頼んでいる、打鍵の形。 */
  get modes(): { readonly applicationCursor: boolean; readonly bracketedPaste: boolean } {
    const { applicationCursorKeysMode, bracketedPasteMode } = this.#xterm.modes;
    return { applicationCursor: applicationCursorKeysMode, bracketedPaste: bracketedPasteMode };
  }

  /** 今の中身を消して、`stream` に届くものを写す。 */
  show(stream: AttachStream): void {
    this.#xterm.write(RESET, () => {
      this.#source = stream;
    });
    this.resize(stream.terminal);
    stream.onData((data) => this.#xterm.write(data, () => stream.consumed(data.length)));
  }

  clear(): void {
    this.#xterm.write(RESET);
  }

  /** ページからすぐに外し、それまでに届いた分と `clear` を済ませてから捨てる。 */
  dispose(): void {
    const { element, textarea } = this.#xterm;
    // xterm は、変換中は描くたびに、あとで変換の窓を動かし直す。捨てたあとに動くと例外になるので、変換を終わらせておく。
    // 外付けキーボードの iPad は、端末から離れても変換を続ける。
    if (element?.querySelector(".composition-view.active")) textarea?.dispatchEvent(new CompositionEvent("compositionend"));
    element?.remove();
    this.#xterm.write("", () => this.#xterm.dispose());
  }

  /** core が決めた大きさに合わせる。それまでに届いた分を、前の大きさで書き終えてから変える。 */
  resize({ cols, rows }: Size): void {
    this.#xterm.write("", () => {
      this.#xterm.resize(cols, rows);
      this.#fitFont();
    });
  }

  /** ほかの画面の大きさで写っていて、ここに入りきらなければ、全体が見えるように文字を縮める。 */
  showWhole(whole: boolean): void {
    this.#showsWhole = whole;
    // 先に頼んだ大きさになってから決める。
    this.#xterm.write("", () => this.#fitFont());
  }

  #fitFont(): void {
    const { options, cols, rows } = this.#xterm;
    const scale = this.#showsWhole && this.#room ? Math.min(1, this.#room.cols / cols, this.#room.rows / rows) : 1;
    let size = Math.ceil(FONT_SIZE * scale * 2) / 2;
    // 1 文字の大きさはピクセルに丸められるので、入るまで試す。
    for (;;) {
      options.fontSize = Math.max(MIN_FONT_SIZE, size);
      const room = this.#fit.proposeDimensions();
      if (scale === 1 || !room || size <= MIN_FONT_SIZE || (room.cols >= cols && room.rows >= rows)) return;
      size -= 0.5;
    }
  }

  focus(): void {
    this.#xterm.focus();
  }

  /** 変換中なら、文字が決まるのを待って、そうでなければその場で、`act` を呼ぶ。 */
  afterComposing(act: () => void): void {
    const { textarea } = this.#xterm;
    if (textarea) afterComposing(textarea, act);
    else act();
  }

  scrollToBottom(): void {
    this.#xterm.scrollToBottom();
  }

  /** 画面 1 枚分ずつ遡るか、戻る。ここでは動かさず、プログラムに任せるものなら false。 */
  scrollHistory(pages: number): boolean {
    if (this.#scrollsItself) return false;
    this.#xterm.scrollPages(pages);
    return true;
  }

  /** 全画面のプログラムと、マウスを使うプログラムは、自分の中身を自分で動かす。 */
  get #scrollsItself(): boolean {
    return this.#xterm.buffer.active.type === "alternate" || this.#xterm.modes.mouseTrackingMode !== "none";
  }

  /** `container` の中に画面を置き、その大きさに入る文字数を伝え続ける。返した関数を呼ぶと止まる。 */
  mount(container: HTMLElement): () => void {
    if (this.#xterm.element) container.append(this.#xterm.element);
    else this.#open(container);

    let visible = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const fit = () => {
      this.#xterm.options.fontSize = FONT_SIZE;
      this.#room = (visible && this.#fit.proposeDimensions()) || null;
      this.#fitFont();
      this.#input.fitted(this.#room);
    };
    const observer = new ResizeObserver(() => {
      const wasVisible = visible;
      visible = container.clientWidth > 0 && container.clientHeight > 0;
      clearTimeout(timer);
      if (visible && wasVisible) timer = setTimeout(fit, FIT_DELAY_MS);
      else fit();
    });
    observer.observe(container);
    return () => {
      clearTimeout(timer);
      observer.disconnect();
      this.#input.fitted(null);
    };
  }

  #open(container: HTMLElement): void {
    this.#xterm.open(container);
    const { element, textarea } = this.#xterm;
    if (!element || !textarea) throw new Error("xterm can't create its screen");
    let focused = false;
    const setFocused = (value: boolean) => {
      focused = value;
      this.#input.focused(value);
    };
    textarea.addEventListener("focus", () => setFocused(true));
    textarea.addEventListener("blur", () => setFocused(false));
    element.addEventListener("keydown", correctKeyCode, { capture: true });
    // xterm は Shift+Enter を Enter と同じ \r で送るので、Claude Code などで改行できない。Alt+Enter と同じ \x1b\r にする。
    // 変換中の Enter は、IME が決めるのに使う。
    element.addEventListener(
      "keydown",
      (event) => {
        const { key, shiftKey, ctrlKey, altKey, metaKey, isComposing, keyCode } = event;
        if (key !== "Enter" || !shiftKey || ctrlKey || altKey || metaKey || isComposing || keyCode === 229) return;
        event.preventDefault();
        event.stopPropagation();
        this.#xterm.input("\x1b\r");
      },
      { capture: true },
    );
    takeTypedText(this.#xterm, element, textarea);
    // プログラムが頼むと（1003）、xterm はマウスが上を通っただけでも報告する。打鍵と同じく、端末の大きさを変えてしまう。
    const pass = (event: MouseEvent) => {
      const reported = this.#xterm.modes.mouseTrackingMode === "any";
      const inUse = focused && this.#input.isChosen() && !this.#showsWhole;
      if (reported && !inUse && event.buttons === 0) event.stopPropagation();
    };
    element.addEventListener("mousemove", pass, { capture: true });
    const scroll = (event: WheelEvent) => {
      if (!this.isActive && this.#scrollsItself) event.stopPropagation();
    };
    element.addEventListener("wheel", scroll, { capture: true });
    // 触れると、この画面の大きさになる。前の大きさで押した場所を、プログラムに伝えない。
    const press = (event: MouseEvent) => {
      if (this.#showsWhole) {
        event.preventDefault();
        event.stopPropagation();
        this.focus();
      }
      this.#input.pressed();
    };
    element.addEventListener("mousedown", press, { capture: true });
    // xterm に任せると、貼り付けた中の ESC を落とさずに送る。
    const paste = (event: ClipboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      const files = event.clipboardData ? pastedFiles(event.clipboardData) : [];
      if (files.length > 0) this.#input.pastedFiles(files);
      else this.#input.pasted(event.clipboardData?.getData("text/plain") ?? "");
    };
    element.addEventListener("paste", paste, { capture: true });
    // Mac・iPad・iPhone では、コピーと貼り付けは Cmd で、Ctrl は端末のもの。
    if (!/^(Mac|iP)/.test(navigator.platform)) this.#useCtrlForClipboard(element);
    this.#scrollByTouch(element);
  }

  /** Ctrl+V と、選んだ文字があるときの Ctrl+C を、打鍵にせずにブラウザに任せる。`^V` は Ctrl+Shift+V で送る。 */
  #useCtrlForClipboard(element: HTMLElement): void {
    let copying = false;
    // false を返すと、xterm は何もせず、ブラウザがいつもの動きをする。
    this.#xterm.attachCustomKeyEventHandler((event) => {
      if (!event.ctrlKey || event.altKey || event.metaKey) return true;
      const key = String.fromCharCode(event.keyCode);
      if (key === "V" && event.shiftKey) {
        if (event.type === "keydown") this.#xterm.input("\x16");
        event.preventDefault();
        return false;
      }
      if (key === "V") return false;
      if (key !== "C" || event.shiftKey) return true;
      // 写すと選択が消える。押し続けたときの繰り返しで、続けて ^C を送らない。
      if (event.type === "keydown" && !event.repeat) copying = this.#xterm.hasSelection();
      return !copying;
    });
    element.addEventListener("copy", () => this.#xterm.clearSelection());
  }

  /** xterm 6 は、指でのスクロールを扱わない。あわせて、パス上の長押しで開き方の窓を出す。 */
  #scrollByTouch(element: HTMLElement): void {
    let lastY = 0;
    let unscrolled = 0;
    let pressTimer: ReturnType<typeof setTimeout> | undefined;
    let pressOrigin: { readonly x: number; readonly y: number } | null = null;
    let longPressed = false;
    const cancelPress = () => {
      clearTimeout(pressTimer);
      pressTimer = undefined;
      pressOrigin = null;
    };
    element.addEventListener(
      "touchstart",
      ({ touches }) => {
        cancelPress();
        longPressed = false;
        const touch = touches[0];
        lastY = touch?.clientY ?? 0;
        unscrolled = 0;
        if (touches.length !== 1 || !touch) return;
        const { clientX, clientY } = touch;
        pressOrigin = { x: clientX, y: clientY };
        pressTimer = setTimeout(() => {
          pressTimer = undefined;
          pressOrigin = null;
          const found = this.#linkAtPoint(clientX, clientY);
          if (!found) return;
          longPressed = true;
          this.#input.openPath?.(found.path);
        }, LONG_PRESS_MS);
      },
      { passive: true },
    );
    element.addEventListener(
      "touchmove",
      (event) => {
        const touch = event.touches[0];
        if (!touch || event.touches.length > 1) {
          cancelPress();
          return;
        }
        if (pressOrigin && Math.hypot(touch.clientX - pressOrigin.x, touch.clientY - pressOrigin.y) > LONG_PRESS_MOVE_PX) {
          cancelPress();
        }
        if (longPressed) {
          event.preventDefault();
          return;
        }
        event.preventDefault();
        const { clientX, clientY } = touch;
        const rowHeight = element.clientHeight / this.#xterm.rows;
        unscrolled += (lastY - clientY) / rowHeight;
        lastY = clientY;
        const lines = Math.trunc(unscrolled);
        unscrolled -= lines;
        if (lines === 0) return;

        if (!this.#scrollsItself) {
          this.#xterm.scrollLines(lines);
          return;
        }
        // 全画面のプログラムには、ホイールとして渡す。矢印とマウスの報告のどちらにするかは xterm が選ぶ。
        // xterm は、ピクセルで渡した小さな動きを 3 割に縮め、1 つのイベントから 1 行分しか送らない。
        const deltaMode = WheelEvent.DOM_DELTA_LINE;
        const wheel = { deltaY: Math.sign(lines), deltaMode, clientX, clientY, bubbles: true, cancelable: true };
        for (let i = 0; i < Math.abs(lines); i++) event.target?.dispatchEvent(new WheelEvent("wheel", wheel));
      },
      { passive: false },
    );
    const endTouch = (event: TouchEvent) => {
      cancelPress();
      if (!longPressed) return;
      event.preventDefault();
      longPressed = false;
    };
    element.addEventListener("touchend", endTouch, { passive: false });
    element.addEventListener("touchcancel", endTouch, { passive: false });
    element.addEventListener("contextmenu", (event) => {
      if (longPressed) event.preventDefault();
    });
  }

  /** 画面上の座標（clientX, clientY）の下にあるパス候補。 */
  #linkAtPoint(clientX: number, clientY: number): BufferLink | null {
    const screen = this.#xterm.element?.querySelector(".xterm-screen") ?? this.#xterm.element;
    const rect = screen?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return null;
    const col = Math.floor(((clientX - rect.left) / rect.width) * this.#xterm.cols);
    const row = Math.floor(((clientY - rect.top) / rect.height) * this.#xterm.rows);
    if (col < 0 || col >= this.#xterm.cols || row < 0 || row >= this.#xterm.rows) return null;
    return findLinkAtCell(this.#xterm.buffer.active, { x: col + 1, y: this.#xterm.buffer.active.viewportY + row + 1 });
  }
}
