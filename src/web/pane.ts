import {
  type AttachStream,
  type ChannelEnd,
  type CloseReason,
  DisconnectedError,
  type HcConnection,
  HcError,
  type TerminalEvent,
} from "../protocol/index.ts";
import { BarKeys } from "./bar-keys.ts";
import type { Drafts } from "./drafts.ts";
import { encodePaste } from "./keys.ts";
import { type Machine, retryDelay } from "./machine.ts";
import { DISPLAY, HISTORY_LINES, Screen, type ScreenInput, type Size } from "./screen.ts";
import type { FileSender } from "./sending.ts";
import { type Readable, Store } from "./store.ts";

/** 端末と、それを開く道。 */
export type Target = { readonly machine: Machine; readonly address: string };

export type PaneState =
  /** 初めて写るまで。マシンとつながるのを待っていることもある。 */
  | { readonly kind: "opening" }
  /** `fitted` でなければ、ほかの画面が最後に操作していて、その大きさで写っている。 */
  | { readonly kind: "open"; readonly fitted: boolean }
  /** 切れた。切れる前の画面を見せたまま、つなぎ直すのを待っている。 */
  | { readonly kind: "reconnecting" }
  /**
   * core に、今はつなげないと断られた。core の先のマシンに届かないか、端末が新しいシェルを待っている。
   * マシンに届くようになっても何も知らされないので、間を延ばしながら試し続ける。
   */
  | { readonly kind: "unavailable" }
  /** プログラムが終わった。最後の画面が残っている。 */
  | { readonly kind: "ended"; readonly reason: CloseReason }
  | { readonly kind: "refused"; readonly error: Error }
  /** 見るのをやめて、捨てた。 */
  | { readonly kind: "closed" };

type Link = {
  readonly connection: HcConnection;
  readonly stream: AttachStream;
  /** core に伝えた、この画面に入る大きさ。 */
  told: Size;
  /** 端末の今の大きさ。core が決める。 */
  actual: Size;
  /** 人がこの画面で操作した。それまでは、ほかに操作した画面があれば、端末の大きさはそちらのもの。 */
  acted: boolean;
  /** この画面にフォーカスがあると、core に伝えてある。 */
  toldFocus: boolean;
  /** 接続が切れたか、core が中継をやめたか、プログラムが終わった。こちらから離れただけなら false。 */
  cut: boolean;
};

/** 見ている間、`Panes` から借りるもの。 */
type Shared = {
  readonly drafts: Drafts;
  readonly files: FileSender;
  /** この端末に打てるようになった。 */
  readonly onFocus: () => void;
  /** この端末に出たパスを押した。 */
  /** `rawPaths` は試す順のパスの候補（`pathCandidates`）。 */
  readonly onOpenPath?: (pane: Pane, rawPaths: readonly string[]) => void;
};

/** 選んでからこれだけ経つと、同じ端末をほかの画面で使い始めているかもしれない。 */
const ACTS_MS = 5_000;
const REATTACH_MS = 1_000;

const encoder = new TextEncoder();

const sameSize = (a: Size, b: Size) => a.cols === b.cols && a.rows === b.rows;

let count = 0;

/**
 * 端末 1 つを写して、打つところ。どの端末かは、作ってから捨てるまで変わらない。だから、打ったもの・貼り付け・
 * 帯のキー・ファイルが、遅れて届いても、ほかの端末に入ることはない。切れたら、同じ端末につなぎ直す。
 */
export class Pane {
  readonly id = `pane-${++count}`;
  /** どの道で開いても、同じ端末なら同じ。 */
  readonly key: string;
  readonly target: Target;
  readonly drafts: Drafts;
  readonly files: FileSender;
  readonly keys: BarKeys;
  readonly #onFocus: () => void;
  readonly #stopWatching: () => void;
  readonly #screen: Screen;
  readonly #state = new Store<PaneState>({ kind: "opening" });
  #link: Link | null = null;
  #attaching = false;
  /** 自分でつなぎ直すまで待っている。 */
  #retry: ReturnType<typeof setTimeout> | undefined;
  /** 今はつなげないと、続けて断られた数。 */
  #refusals = 0;
  /** この時刻までの 1 度目だけ、人の操作としてつなぐ。あとは resumed で、人が操作するまで端末の大きさを変えない。 */
  #actsUntil = 0;
  /** つなぎ始めてから一覧で知らされた、端末の大きさ。変わるたびに届くので、つないだ返事にある大きさより確か。 */
  #announced: Size | null = null;
  #fit: Size | null = null;
  #active = false;
  #focused = false;
  #wasChosen = false;
  #mounted = false;
  #focusesWhenMounted = false;
  #opensKeyboardWhenMounted = false;
  #entered = 0;

  constructor(key: string, target: Target, { drafts, files, onFocus, onOpenPath }: Shared, createScreen = (input: ScreenInput) => new Screen(input)) {
    this.key = key;
    this.target = target;
    this.drafts = drafts;
    this.files = files;
    this.#onFocus = onFocus;
    this.#screen = createScreen({
      pressed: () => this.choose(),
      isChosen: () => this.#link?.acted ?? false,
      typed: (text) => this.keys.type(text),
      typedBytes: (bytes) => this.#act((stream) => stream.write(bytes)),
      pasted: (text) => this.paste(text),
      pastedFiles: (files) => this.files.send(files),
      focused: (focused) => this.#setFocused(focused),
      fitted: (size) => this.#setFit(size),
      openPath: (rawPaths) => onOpenPath?.(this, rawPaths),
    });
    this.keys = new BarKeys(
      this.#screen,
      (text) => this.#write(text),
      (act) => this.afterComposing(act),
    );
    const unwatchState = target.machine.state.subscribe(() => this.#attach());
    const unwatchEvents = target.machine.onEvent((event) => this.#receive(event));
    this.#stopWatching = () => {
      unwatchState();
      unwatchEvents();
    };
    files.bind(this);
  }

  get state(): Readable<PaneState> {
    return this.#state;
  }

  /** 端末に文字を入れた回数。矢印やマウスの報告は数えない。 */
  get entered(): number {
    return this.#entered;
  }

  /** 見えている端末のうち、打つ先になっている 1 つ。 */
  get isActive(): boolean {
    return this.#active;
  }

  /** 人がこの端末を選んだか、使った。開いたタブで見えているだけなら false。切れてつなぎ直しても、変わらない。 */
  get wasChosen(): boolean {
    return this.#wasChosen;
  }

  /** 画面に入る大きさ。置いて測るまでは null。 */
  get size(): Size | null {
    return this.#fit;
  }

  /** 打つ先を決めるのは、`Panes` だけ。 */
  setActive(active: boolean): void {
    this.#active = active;
    this.#screen.isActive = active;
    if (!active) this.keys.reset();
  }

  /** `container` に画面を置く。返した関数を呼ぶと外れる。つなぐのは、置いて大きさが決まってから。 */
  mount(container: HTMLElement): () => void {
    const unmount = this.#screen.mount(container);
    this.#mounted = true;
    if (this.#focusesWhenMounted) this.focus(this.#opensKeyboardWhenMounted);
    return unmount;
  }

  /**
   * まだ置いていなければ、置いたときにフォーカスする。
   * `opensKeyboard` は、指で使う画面でソフトキーボードも出すとき（帯のキーボードのボタンと、入力欄から戻るとき）だけ。
   */
  focus(opensKeyboard = false): void {
    this.#focusesWhenMounted = !this.#mounted;
    this.#opensKeyboardWhenMounted = opensKeyboard;
    this.#screen.focus(opensKeyboard);
  }

  /**
   * 端末で変換中なら、文字が決まるのを待って、そうでなければその場で、`act` を呼ぶ。待つ間に打つ先が別の端末に移ったか、
   * 閉じたら、呼ばない。端末を替えるのは、使う `Pane` を替えることなので、打つ先かどうかで見分ける。
   */
  afterComposing(act: () => void): void {
    const wasActive = this.#active;
    this.#screen.afterComposing(() => {
      if (this.#active === wasActive) act();
    });
  }

  /** 人がこの端末を選んだ。並べて見せているだけの端末は、選ぶまで、端末の大きさを変えない。 */
  choose(): void {
    this.#wasChosen = true;
    const link = this.#link;
    if (link && (!link.acted || !sameSize(link.actual, link.told))) this.takeSize();
    if (link?.acted) this.#tellFocus(link);
    const state = this.#state.get();
    if (state.kind === "refused" && !isOver(state.error)) this.#state.set({ kind: "opening" });
    if (this.#state.get().kind !== "opening") return;
    // 切れている間に選んでも、つながったときには、ほかの画面で使っているかもしれない。
    this.#actsUntil = Date.now() + ACTS_MS;
    this.#attach();
  }

  /** 見るのをやめて、画面ごと捨てる。端末は動き続ける。 */
  close(): void {
    this.setActive(false);
    this.#stopWatching();
    clearTimeout(this.#retry);
    this.#link?.stream.close();
    this.#link = null;
    this.#screen.clear();
    this.#screen.dispose();
    this.#state.set({ kind: "closed" });
  }

  /** つながっていなければ、送らずに false を返す。つながってからも送らない。`before` は、貼り付ける前に打つ文字。 */
  paste(text: string, before = ""): boolean {
    if (text === "") return true;
    // 入力欄を通さずに端末に届く。
    this.#screen.typedOutside();
    return this.#write(before + encodePaste(text, this.#screen.modes.bracketedPaste));
  }

  /** 入力欄に書きかけた文。この端末を閉じても残り、開き直すと戻る。 */
  get draft(): string {
    return this.drafts.read(this.key);
  }

  set draft(text: string) {
    this.drafts.write(this.key, text);
  }

  /** 入力欄に書いた文を貼り付ける。送れなければ、残して false を返す。 */
  sendDraft(): boolean {
    // 終わりの改行は送らない。貼り付けの印を頼まないシェルでは、書きかけの文が動く。
    const text = this.draft.replace(/\n\s*$/, "");
    if (!this.paste(text)) return false;
    const link = this.#link;
    if (text !== "" && link) void this.drafts.sent(this.key, text, arrival(link));
    else this.draft = "";
    return true;
  }

  /** ほかの画面の大きさで写っている端末を、この画面の大きさにする。 */
  takeSize(): void {
    const link = this.#link;
    if (!link || !this.#fit) return;
    this.#wasChosen = true;
    link.told = this.#fit;
    link.acted = true;
    link.stream.resize(link.told.cols, link.told.rows);
    // 合うまでの間に、文字を縮めてから戻すと、ちらつく。
    this.#screen.showWhole(false);
  }

  #write(text: string): boolean {
    const sent = this.#act((stream) => stream.write(encoder.encode(text)));
    if (!sent) return false;
    // ESC で始まるもののうち、文字が入るのは貼り付けだけ。
    if (!text.startsWith("\x1b") || text.startsWith("\x1b[200~")) this.#entered++;
    this.#screen.scrollToBottom();
    return true;
  }

  /** 人の操作を送る。core は最後に操作した画面に大きさを合わせるので、先に今の大きさを伝える。 */
  #act(send: (stream: AttachStream) => void): boolean {
    const link = this.#link;
    if (!link) return false;
    if (this.#fit && !sameSize(link.told, this.#fit)) this.takeSize();
    this.#wasChosen = true;
    link.acted = true;
    this.#tellFocus(link);
    send(link.stream);
    return true;
  }

  /** つなぎ直したら、人が次に操作したときに伝え直す。フォーカスも人の操作に数えられ、端末の大きさを変えるため。 */
  #tellFocus(link: Link): void {
    if (!this.#focused || link.toldFocus) return;
    link.toldFocus = true;
    link.stream.focus(true);
  }

  #setFocused(focused: boolean): void {
    this.#focused = focused;
    if (focused) {
      if (this.#link?.acted) this.#tellFocus(this.#link);
      this.#onFocus();
    } else if (this.#link?.toldFocus) {
      this.#link.toldFocus = false;
      this.#link.stream.focus(false);
    }
  }

  #setFit(size: Size | null): void {
    this.#fit = size;
    if (this.#link) this.#settleSize(this.#link);
    else this.#attach();
  }

  /** つなげるときだけつなぐ。つなげなければ、マシンの状態か画面の大きさが変わったときに、また呼ばれる。 */
  #attach(): void {
    const machine = this.target.machine.state.get();
    const size = this.#fit;
    const { kind } = this.#state.get();
    if (kind === "ended" || kind === "refused" || kind === "closed") return;
    if (machine.kind !== "online" || !size || this.#attaching) return;
    if (this.#link && !this.#isOutgrown(this.#link)) return;

    clearTimeout(this.#retry);
    const resumed = Date.now() >= this.#actsUntil || document.visibilityState === "hidden";
    this.#actsUntil = 0;
    this.#announced = null;
    this.#attaching = true;
    machine.connection
      .attach({
        terminal: this.target.address,
        ...size,
        history: HISTORY_LINES,
        resumed,
        display: DISPLAY,
      })
      .then(
        (stream) => {
          this.#attaching = false;
          this.#attached(machine.connection, stream, size, resumed);
        },
        (error: Error) => {
          this.#attaching = false;
          this.#refused(error);
        },
      );
  }

  #attached(connection: HcConnection, stream: AttachStream, told: Size, resumed: boolean): void {
    const before = this.#link;
    if (this.#state.get().kind === "closed" || before?.acted) {
      stream.close();
      // 大きさを伝えるためにつなぎ直している間に、人が操作した。
      if (before) this.#settleSize(before);
      return;
    }
    const actual = this.#announced ?? stream.terminal;
    const link: Link = { connection, stream, told, actual, acted: !resumed, toldFocus: false, cut: false };
    this.#link = link;
    this.#refusals = 0;
    this.#screen.show(stream);
    this.#screen.resize(link.actual);
    before?.stream.close();
    // つなぐ返事を待つ間に、人が選んだ。
    if (Date.now() < this.#actsUntil) this.takeSize();
    if (link.acted) this.#tellFocus(link);
    else this.#screen.showWhole(!sameSize(link.actual, link.told));
    this.#actsUntil = 0;
    this.#settleSize(link);
    // 返事と同じかたまりで終わりも届いていると、渡したその場で呼ばれるので、最後に渡す。
    stream.onClose((end) => {
      if (link !== this.#link) return;
      link.cut = true;
      this.#closed(end);
    });
  }

  #closed(end: ChannelEnd): void {
    this.#link = null;
    if (end.kind === "ended") return this.#state.set({ kind: "ended", reason: end });
    this.#state.set({ kind: "reconnecting" });
    // 接続は生きたまま core が中継をやめた。つなぎ直すと、使える機能を決め直せる。
    if (end.kind === "detached") this.#attachLater(REATTACH_MS);
  }

  #refused(error: Error): void {
    const { kind } = this.#state.get();
    // 大きさを伝えるためにつなぎ直せなくても、前のつながりで見えている。
    if (this.#link || kind === "ended" || kind === "closed") return;
    if (error instanceof DisconnectedError) return this.#state.set({ kind: "reconnecting" });
    const unavailable = error instanceof HcError && error.kind === "unavailable";
    if (!unavailable) return this.#state.set({ kind: "refused", error });
    this.#state.set({ kind: "unavailable" });
    this.#attachLater(retryDelay(this.#refusals++));
  }

  #attachLater(ms: number): void {
    this.#retry = setTimeout(() => this.#attach(), ms);
  }

  #receive(event: TerminalEvent): void {
    const { address } = this.target;
    const link = this.#link;
    const size = sizeIn(event, address);
    if (size) this.#announced = size;
    if (link && size) {
      if (!sameSize(link.actual, size)) this.#screen.resize(size);
      link.actual = size;
      this.#screen.showWhole(!sameSize(size, link.told));
      this.#settleSize(link);
    }
    // 終わったかつなげなかった端末が、新しいシェルなどで戻ってきた。
    const { kind } = this.#state.get();
    const gone = kind === "ended" || kind === "refused" || kind === "unavailable";
    if (!link && gone && isBack(event, address)) {
      this.#state.set({ kind: "reconnecting" });
      this.#attach();
    }
  }

  /** 端末はこの画面に合わせてあるのに、この画面の大きさが変わった。 */
  #isOutgrown({ actual, told }: Link): boolean {
    return this.#fit !== null && sameSize(actual, told) && !sameSize(told, this.#fit);
  }

  /**
   * 画面の大きさが変わったら core に伝える。ただし、ほかの画面の大きさで写っている間は、
   * 人がこの画面を操作するまで伝えない。伝えると、ほかの人が使っている端末の大きさが変わる。
   * RESIZE は人の操作に数えられるので、見ているだけの端末では送らず、新しい大きさで、もう 1 度 resumed でつなぐ。
   */
  #settleSize(link: Link): void {
    if (this.#isOutgrown(link)) {
      if (link.acted) this.takeSize();
      else this.#attach();
    }
    const fitted = !this.#fit || sameSize(link.actual, this.#fit);
    const state = this.#state.get();
    if (state.kind === "open" && state.fitted === fitted) return;
    this.#state.set({ kind: "open", fitted });
  }
}

/** 断られたわけが、端末が終わっていること。選び直しても開けない。 */
export function isOver(error: Error): boolean {
  return error instanceof HcError && (error.kind === "not_found" || error.kind === "finished");
}

/**
 * 今までに書いたものが、core に届いたか。切れた回線に書いても、すぐにはわからない。
 * core は届いた順に読むので、あとに送った呼び出しに答えが来れば、届いている。
 */
async function arrival(link: Link): Promise<boolean> {
  try {
    await link.connection.call("server.status");
  } catch {
    return false;
  }
  // core が先に中継をやめていれば、届いても捨てられている。
  return !link.cut;
}

function sizeIn(event: TerminalEvent, address: string): Size | null {
  switch (event.kind) {
    case "snapshot":
      return event.terminals.find((terminal) => terminal.address === address) ?? null;
    case "put":
      return event.terminal.address === address ? event.terminal : null;
    case "update": {
      const { cols, rows } = event.fields;
      return event.address === address && cols !== undefined && rows !== undefined ? { cols, rows } : null;
    }
    default:
      return null;
  }
}

function isBack(event: TerminalEvent, address: string): boolean {
  const terminals = event.kind === "snapshot" ? event.terminals : event.kind === "put" ? [event.terminal] : [];
  return terminals.some((terminal) => terminal.address === address && terminal.state === "live");
}
