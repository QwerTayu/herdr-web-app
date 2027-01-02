import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { Terminal as Xterm } from "@xterm/xterm";
import type { AttachStream, Display } from "../protocol/index.ts";
import { copiedText, pastedFiles } from "./clipboard.ts";
import { afterComposing } from "./composition.ts";
import { fitGlyphs, watchRows } from "./glyph-fit.ts";
import { watchKeyRequests } from "./key-requests.ts";
import { encodeKey, type KeyModes } from "./keys.ts";
import { KittyImages } from "./kitty-images.ts";
import { hidePlaceholders, type KittyCell, watchKitty } from "./kitty-layer.ts";
import { KittyReader, kittyReply } from "./kitty.ts";
import type { Picked } from "./prepare.ts";
import "./screen.css";
import { textSize } from "./preferences.ts";
import { terminalLinks, terminalPaths } from "./terminal-links.ts";
import { TouchScreen } from "./touch-screen.ts";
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
  /** 端末に出たパスを Cmd/Ctrl+クリックするか、指でタップした。 */
  /** 試す順のパスの候補。 */
  openPath?(rawPaths: readonly string[]): void;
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

/** 縮めるときの、いちばん小さい文字。読めなくても、どこで何が動いているかはわかる。 */
const MIN_FONT_SIZE = 2;

/** 途中で終わった制御の並びを打ち切り（CAN）、端末を初めの状態に戻す（RIS）。遡れる行も消える。 */
const RESET = "\x18\x1bc";

/** xterm は、フォーカスの報告（1004）を応答と同じ口から出す。 */
const FOCUS_REPORTS = ["\x1b[I", "\x1b[O"];

/** 窓の端をつまんでいる間などは、大きさが落ち着くのを待つ。 */
const FIT_DELAY_MS = 60;

/** Windows の Chrome は、ホイールの 1 目盛りを 100 ピクセルで知らせる。Herdr アプリと同じく、これでプログラムを 3 行動かす。 */
const NOTCH_PX = 100;
const NOTCH_LINES = 3;
/** xterm は、これより小さいピクセルの動きをタッチパッドとみなし、行の高さの 3 割ずつ進める。その動きは xterm に任せる。 */
const TOUCHPAD_PX = 50;

/**
 * 人が回したホイールのイベントが、何行分か。タッチパッドの小さな動きは null。
 * Firefox は、deltaMode より先に deltaY を読まれると、行ではなくピクセルで知らせるので、deltaMode を先に読む。
 */
function linesOf(event: WheelEvent, rows: number): number | null {
  const mode = event.deltaMode;
  const { deltaY } = event;
  if (mode === WheelEvent.DOM_DELTA_LINE) return deltaY;
  if (mode === WheelEvent.DOM_DELTA_PAGE) return deltaY * rows;
  return Math.abs(deltaY) < TOUCHPAD_PX ? null : (deltaY * NOTCH_LINES) / NOTCH_PX;
}

/** 指で使う画面か。ソフトキーボードは、帯のボタンからだけ出す。 */
const byTouch = (): boolean => matchMedia("(any-pointer: coarse)").matches;

/** パスを開く修飾キーが押されているか。Mac は Cmd、ほかは Ctrl。 */
export function isLinkModifier(event: Pick<MouseEvent, "metaKey" | "ctrlKey" | "altKey">, platform = globalThis.navigator?.platform ?? ""): boolean {
  if (event.altKey) return false;
  return /^(Mac|iP)/.test(platform) ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}

/**
 * xterm の公開の API にないものを、中から借りる。package.json で版を固定し、screen.test.ts で確かめる。
 *
 * - `coreService.onUserInput`: 人の入力と、プログラムの問い合わせへの自動の応答を見分ける方法が、公開の API にない。
 *   中では、人の入力のときだけ `onData` の直前に `onUserInput` が呼ばれる。
 * - `unicodeService.wcwidth`: 字形を縮めてよいかを決めるのに、xterm がその文字を何セルに置いたかが要る（glyph-fit.ts）。
 *   `unicode.activeVersion` で選んだ表そのものなので、数え方が食い違うことがない。
 * - `buffer.active.getNullCell()`: kitty の印が左のマスの続きかを見分けるのに、下線の色も要る。
 *   公開の IBufferCell には、下線の色と種類を読むメソッドがない。
 * - `_oscLinkService.getLinkData` とセルの `extended.urlId`: プログラムが付けたリンクの行き先（OSC 8）を、セルから読む方法がない。
 *   使うのは terminal-links.ts で、型もそちらにある。
 * - `coreMouseService.triggerMouseEvent`: xterm は横のホイールを捨てる。報告の形はプログラムの頼み方で変わるので、作るのは xterm に任せる。
 */
type XtermInternals = {
  readonly buffer: { readonly active: { getNullCell(): KittyCell } };
  readonly _core: {
    readonly coreService: { onUserInput(listener: () => void): unknown };
    readonly unicodeService: { wcwidth(cp: number): number };
    readonly coreMouseService: {
      triggerMouseEvent(event: {
        col: number; row: number; x: number; y: number; button: number; action: number; ctrl: boolean; alt: boolean; shift: boolean;
      }): boolean;
    };
  };
};

/**
 * iPad の Safari は、外付けキーボードの Ctrl+C と Ctrl+M を Enter、Ctrl+H を Backspace の番号で知らせ、そのとおりに入力欄を
 * 書き換える。xterm も番号だけを見るので、止めるつもりのコマンドが動く。文字のキーなら、その文字の番号に直す。
 */
function correctKeyCode(event: KeyboardEvent): void {
  if (!event.ctrlKey || event.keyCode >= 0x20 || !/^[a-z]$/i.test(event.key)) return;
  Object.defineProperty(event, "keyCode", { value: event.key.toUpperCase().charCodeAt(0) });
  event.preventDefault();
}

/** 横に回した分が、何桁分か。縦に回したなら null。Shift を押したホイールは、縦の動きのまま届くブラウザでも横とみなす。 */
function columnsOf(event: WheelEvent, cell: number, cols: number): number | null {
  const mode = event.deltaMode;
  const { deltaX, deltaY, shiftKey } = event;
  // 縦になぞる指やタッチパッドは、少し横にもぶれる。Shift を押して縦に回したときも同じなので、大きく動いた方を使う。
  const sideways = Math.abs(deltaX) > Math.abs(deltaY);
  const delta = sideways ? deltaX : deltaY;
  if (!delta || (!sideways && !shiftKey)) return null;
  if (mode === WheelEvent.DOM_DELTA_LINE) return delta * NOTCH_LINES;
  if (mode === WheelEvent.DOM_DELTA_PAGE) return delta * cols;
  return delta / cell;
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
    fontSize: textSize.get(),
    scrollback: HISTORY_LINES,
    theme: THEME,
  });
  readonly #fit = new FitAddon();
  readonly #disambiguates = watchKeyRequests(this.#xterm);
  /** xterm が今読んでいるバイト列の出どころ。xterm は遅れて読むので、つなぎ直した直後は前のつながりのことがある。 */
  #source: AttachStream | null = null;
  readonly #images = new KittyImages(() => this.#xterm.refresh(0, this.#xterm.rows - 1));
  /** 描き直された行の見張りを止める。 */
  #stopWatchingRows: (() => void) | null = null;
  /** 入力欄を通さずに端末に打ったことを、入力欄の文字を送るところ（typed-text.ts）に伝える。開くまでは、入力欄がない。 */
  #typedOutside = () => {};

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
    // xterm は OSC 52 を読み捨てる。書く頼みだけを受け、読む頼みには何も返さない。
    this.#xterm.parser.registerOscHandler(52, (payload) => {
      const text = copiedText(payload);
      if (text !== null) void navigator.clipboard?.writeText(text).catch(() => {});
      return true;
    });
    this.#registerPathLinks();
  }

  /** 端末の行からローカルのパスを見つけ、Mac は Cmd+クリック、ほかは Ctrl+クリックで開く。修飾キーなしは端末に任せる。 */
  #registerPathLinks(): void {
    this.#xterm.registerLinkProvider({
      provideLinks: (bufferLineNumber, callback) => {
        const links = terminalLinks(this.#xterm, bufferLineNumber - 1);
        if (links.length === 0) return callback(undefined);
        callback(
          links.map((link) => ({
            range: { start: link.start, end: link.end },
            text: link.text,
            activate: (event) => {
              if (!isLinkModifier(event)) return;
              event.preventDefault();
              this.#input.openPath?.(terminalPaths(this.#xterm.buffer.active, link));
            },
          })),
        );
      },
    });
  }

  /** プログラムが頼んでいる、打鍵の形。 */
  get modes(): KeyModes & { readonly bracketedPaste: boolean } {
    const { applicationCursorKeysMode, bracketedPasteMode } = this.#xterm.modes;
    return { applicationCursor: applicationCursorKeysMode, bracketedPaste: bracketedPasteMode, disambiguate: this.#disambiguates() };
  }

  /** 今の中身を消して、`stream` に届くものを写す。 */
  show(stream: AttachStream): void {
    this.#xterm.write(RESET, () => {
      this.#images.reset(this.#source?.terminal.address === stream.terminal.address);
      this.#source = stream;
    });
    this.resize(stream.terminal);
    const reader = new KittyReader();
    stream.onData((data) => {
      const { text, commands } = reader.read(data);
      let start = 0;
      for (const command of commands) {
        // 合図より前の文字を読み終えたところで返す。直後の DA1 への応答を先に送らない。
        this.#xterm.write(text.subarray(start, command.offset), () => {
          const reply = kittyReply(command);
          if (reply) this.#source?.reply(reply);
          else this.#images.handle(command);
        });
        start = command.offset;
      }
      // 取り出した合図や、続きを待つ分も CREDIT に含める。
      this.#xterm.write(start ? text.subarray(start) : text, () => stream.consumed(data.length));
    });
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
    this.#stopWatchingRows?.();
    this.#stopWatchingRows = null;
    element?.remove();
    this.#xterm.write("", () => {
      this.#images.reset(false);
      this.#xterm.dispose();
    });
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
    let size = Math.ceil(textSize.get() * scale * 2) / 2;
    // 1 文字の大きさはピクセルに丸められるので、入るまで試す。
    for (;;) {
      options.fontSize = Math.max(MIN_FONT_SIZE, size);
      const room = this.#fit.proposeDimensions();
      if (scale === 1 || !room || size <= MIN_FONT_SIZE || (room.cols >= cols && room.rows >= rows)) return;
      size -= 0.5;
    }
  }

  /**
   * 打つ先をこの端末にする。`opensKeyboard` のときだけ、指で使う画面のソフトキーボードも出す。
   * 端末を触って打つ先が移るときは、キーボードを出さない（`inputMode` の `none` が、出るのを止める）。
   */
  focus(opensKeyboard = false): void {
    const { textarea } = this.#xterm;
    if (textarea && opensKeyboard) {
      // すでにこの欄にフォーカスがあると `focus()` は何も起こさず、iOS はキーボードを出し直さない。いったん離す。
      if (textarea.inputMode === "none" && document.activeElement === textarea) textarea.blur();
      textarea.inputMode = "";
    }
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

  /** 帯のキーで、入力欄を通さずに端末に打った。入力欄に残る文字を変換し直しても、端末では打ち直さない。 */
  typedOutside(): void {
    this.#typedOutside();
  }

  /** 全画面のプログラムと、マウスを使うプログラムは、自分の中身を自分で動かす。 */
  get #scrollsItself(): boolean {
    return this.#xterm.buffer.active.type === "alternate" || this.#xterm.modes.mouseTrackingMode !== "none";
  }

  /** 端末を描いてある範囲。隠れていて大きさが 0 なら、行と桁に直せないので null。 */
  get #box(): DOMRect | null {
    const box = this.#xterm.element?.querySelector(".xterm-screen")?.getBoundingClientRect();
    return box && box.width > 0 && box.height > 0 ? box : null;
  }

  /** マウスを使うプログラムに、横のホイールを `columns` 回（右が正）伝える。Claude Code は、1 回で表を 1 桁動かす。 */
  #scrollSideways(columns: number, { clientX, clientY }: { readonly clientX: number; readonly clientY: number }): void {
    const box = this.#box;
    if (!box) return;
    const { coreMouseService } = (this.#xterm as unknown as XtermInternals)._core;
    // xterm の getMouseReportCoords と同じく、端末の外に出た場所は端に寄せる。外の場所は、xterm が報告を捨てる。
    const left = Math.min(Math.max(clientX - box.left, 0), box.width - 1);
    const top = Math.min(Math.max(clientY - box.top, 0), box.height - 1);
    const at = {
      col: Math.floor((left / box.width) * this.#xterm.cols),
      row: Math.floor((top / box.height) * this.#xterm.rows),
      x: Math.floor(left),
      y: Math.floor(top),
    };
    // xterm の番号。ボタン 4 はホイール、動き 2 は左、3 は右。xterm は渡したものを書き換えるので、毎回作る。
    for (let i = 0; i < Math.abs(columns); i++) {
      coreMouseService.triggerMouseEvent({ ...at, button: 4, action: columns < 0 ? 2 : 3, ctrl: false, alt: false, shift: false });
    }
  }

  /** `container` の中に画面を置き、その大きさに入る文字数を伝え続ける。返した関数を呼ぶと止まる。 */
  mount(container: HTMLElement): () => void {
    if (this.#xterm.element) container.append(this.#xterm.element);
    else this.#open(container);

    let visible = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const fit = () => {
      this.#xterm.options.fontSize = textSize.get();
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
    // 設定の窓で文字の大きさを変えたら、入る文字数も測り直して core に伝える。xterm は 1 文字の大きさを
    // あとから測り直すので、字だけをすぐに変え、測るのは少し待ってから。すぐに測ると、前の字の幅で数えた大きさを送る。
    const stopWatchingSize = textSize.subscribe((size) => {
      this.#xterm.options.fontSize = size;
      clearTimeout(timer);
      timer = setTimeout(fit, FIT_DELAY_MS);
    });
    return () => {
      clearTimeout(timer);
      observer.disconnect();
      stopWatchingSize();
      this.#input.fitted(null);
    };
  }

  #open(container: HTMLElement): void {
    this.#xterm.open(container);
    const { element, textarea } = this.#xterm;
    if (!element || !textarea) throw new Error("xterm can't create its screen");
    const rows = element.querySelector(".xterm-rows");
    if (!rows) throw new Error("xterm can't create its rows");
    const { _core: { unicodeService }, buffer } = this.#xterm as unknown as XtermInternals;
    const screen = element.querySelector<HTMLElement>(".xterm-screen");
    if (screen) watchKitty(this.#xterm, screen, buffer.active.getNullCell(), this.#images, THEME.background);
    this.#stopWatchingRows = watchRows(rows, (redrawn) => {
      hidePlaceholders(redrawn);
      fitGlyphs(redrawn, {
        // xterm は行の要素を「セルの幅 × 桁数」にする。書いてある値なので、読んでもレイアウトのやり直しは起きない。
        cell: Number.parseFloat((rows.firstElementChild as HTMLElement | null)?.style.width ?? "") / this.#xterm.cols,
        cells: (cp) => unicodeService.wcwidth(cp),
      });
    });
    let focused = false;
    const setFocused = (value: boolean) => {
      focused = value;
      this.#input.focused(value);
    };
    textarea.addEventListener("focus", () => setFocused(true));
    textarea.addEventListener("blur", () => setFocused(false));
    // 指で使う画面では、端末を触っただけではソフトキーボードを出さない。帯のボタンが `focus(true)` で許す。
    if (byTouch()) {
      textarea.inputMode = "none";
      textarea.addEventListener("blur", () => {
        textarea.inputMode = "none";
      });
    }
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
        this.#typedOutside();
        this.#xterm.input("\x1b\r");
      },
      { capture: true },
    );
    // xterm は、プログラムが見分けられる形を頼んでいても、Ctrl+Enter を Enter と同じ \r で送る。
    element.addEventListener(
      "keydown",
      (event) => {
        const { key, shiftKey, ctrlKey, altKey, metaKey, isComposing, keyCode } = event;
        if (key !== "Enter" || !ctrlKey || shiftKey || metaKey || isComposing || keyCode === 229) return;
        if (!this.modes.disambiguate) return;
        event.preventDefault();
        event.stopPropagation();
        this.#typedOutside();
        this.#xterm.input(encodeKey("enter", { ctrl: true, alt: altKey }, this.modes));
      },
      { capture: true },
    );
    this.#typedOutside = takeTypedText(this.#xterm, element, textarea);
    // プログラムが頼むと（1003）、xterm はマウスが上を通っただけでも報告する。打鍵と同じく、端末の大きさを変えてしまう。
    const pass = (event: MouseEvent) => {
      const reported = this.#xterm.modes.mouseTrackingMode === "any";
      const inUse = focused && this.#input.isChosen() && !this.#showsWhole;
      if (reported && !inUse && event.buttons === 0) event.stopPropagation();
    };
    element.addEventListener("mousemove", pass, { capture: true });
    // xterm 6 は、全画面のプログラムとマウスを使うプログラムに、ホイールのイベント 1 つにつき、矢印かマウスの報告を 1 つしか送らない。
    // それでは 1 目盛りで 1 行しか動かないので、回した分を行の数に直し、1 行ずつのイベントにして xterm に渡す。
    let unscrolled = 0;
    let unscrolledColumns = 0;
    const scroll = (event: WheelEvent) => {
      if (!this.#scrollsItself) return;
      if (!this.isActive) return event.stopPropagation();
      if (event.isTrusted && this.#xterm.modes.mouseTrackingMode !== "none") {
        const { cols } = this.#xterm;
        const box = this.#box;
        const columns = columnsOf(event, (box?.width ?? 0) / cols, cols);
        if (columns !== null) {
          // Mac のブラウザが、横の動きで前のページに戻らないように、ここで止める。
          event.preventDefault();
          event.stopPropagation();
          if (!box) return;
          if (Math.sign(unscrolledColumns) !== Math.sign(columns)) unscrolledColumns = 0;
          unscrolledColumns += columns;
          const whole = Math.trunc(unscrolledColumns);
          unscrolledColumns -= whole;
          return this.#scrollSideways(whole, event);
        }
      }
      // 指でなぞった分と、ここで分けた分は、ページが作ったイベントなので、そのまま渡す。Shift のホイールは、xterm が送らない。
      if (!event.isTrusted || event.shiftKey) return;
      const lines = linesOf(event, this.#xterm.rows);
      if (!lines) return;
      event.preventDefault();
      event.stopPropagation();
      if (Math.sign(unscrolled) !== Math.sign(lines)) unscrolled = 0;
      unscrolled += lines;
      const whole = Math.trunc(unscrolled);
      unscrolled -= whole;
      // 修飾キーは、マウスの報告に載る。
      const { clientX, clientY, ctrlKey, altKey, metaKey } = event;
      const line = { deltaY: Math.sign(whole), deltaMode: WheelEvent.DOM_DELTA_LINE, clientX, clientY, ctrlKey, altKey, metaKey, bubbles: true, cancelable: true };
      for (let i = 0; i < Math.abs(whole); i++) event.target?.dispatchEvent(new WheelEvent("wheel", line));
    };
    element.addEventListener("wheel", scroll, { capture: true, passive: false });
    // 触れると、この画面の大きさになる。前の大きさで押した場所を、プログラムに伝えない。
    const press = (event: MouseEvent) => {
      if (!this.#showsWhole) return this.#input.pressed();
      // マウスを頼んでいないプログラムには、押した場所は伝わらない。xterm に文字を選ばせ、大きさは `click` で取る。
      if (this.#xterm.modes.mouseTrackingMode === "none") return;
      event.preventDefault();
      event.stopPropagation();
      this.focus();
      this.#input.pressed();
    };
    element.addEventListener("mousedown", press, { capture: true });
    // 選んでいる間に大きさを取ると、core が知らせる行の数で xterm が選んだ文字を消す。選ばずに押したときだけ取る。
    const click = () => {
      if (this.#showsWhole && !this.#xterm.hasSelection()) this.#input.pressed();
    };
    element.addEventListener("click", click, { capture: true });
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
    new TouchScreen(this.#xterm, {
      scrollsItself: () => this.#scrollsItself,
      scrollsSideways: () => this.#xterm.modes.mouseTrackingMode !== "none",
      // 縦になぞった分はホイールとして届くので、上の `scroll` が止める。
      scrollSideways: (columns, at) => this.isActive && this.#scrollSideways(columns, at),
      openPath: (rawPaths) => this.#input.openPath?.(rawPaths),
    }).watch(element);
  }

  /**
   * Ctrl+V を打鍵にせずにブラウザに任せ、選んだ文字があるときの Ctrl+C は、選んだ文字を自分でクリップボードに書く。`^V` は Ctrl+Shift+V で送る。
   * Ctrl+C をブラウザに任せると、Chrome は入力欄に選んだ文字がないのでコピーできないと見て、何もしない（端末の文字は canvas に描いてある）。
   */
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
      if (event.type === "keydown" && !event.repeat) {
        copying = this.#xterm.hasSelection();
        if (copying) {
          const text = this.#xterm.getSelection();
          this.#xterm.clearSelection();
          void navigator.clipboard?.writeText(text).catch(() => {});
        }
      }
      if (copying) event.preventDefault();
      return !copying;
    });
    element.addEventListener("copy", () => this.#xterm.clearSelection());
  }
}
