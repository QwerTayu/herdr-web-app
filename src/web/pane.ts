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
import { Drafts } from "./drafts.ts";
import { encodePaste } from "./keys.ts";
import { type Machine, retryDelay } from "./machine.ts";
import { DISPLAY, HISTORY_LINES, Screen, type ScreenInput, type Size } from "./screen.ts";
import { FileSender } from "./sending.ts";
import { type Readable, Store } from "./store.ts";

/** 人が選んだ端末。 */
export type Target = { readonly machine: Machine; readonly address: string };

export type PaneState =
  | { readonly kind: "empty" }
  /** 選んでから、初めて写るまで。マシンとつながるのを待っていることもある。 */
  | { readonly kind: "opening"; readonly target: Target }
  /** `fitted` でなければ、ほかの画面が最後に操作していて、その大きさで写っている。 */
  | { readonly kind: "open"; readonly target: Target; readonly fitted: boolean }
  /** 切れた。切れる前の画面を見せたまま、つなぎ直すのを待っている。 */
  | { readonly kind: "reconnecting"; readonly target: Target }
  /**
   * core に、今はつなげないと断られた。core の先のマシンに届かないか、端末が新しいシェルを待っている。
   * マシンに届くようになっても何も知らされないので、間を延ばしながら試し続ける。
   */
  | { readonly kind: "unavailable"; readonly target: Target }
  /** プログラムが終わった。最後の画面が残っている。 */
  | { readonly kind: "ended"; readonly target: Target; readonly reason: CloseReason }
  | { readonly kind: "refused"; readonly target: Target; readonly error: Error };

/** 選んでから別の端末を選ぶまで。前の choice に遅れて届いたものは、すべて捨てる。 */
type Choice = {
  readonly target: Target;
  readonly stopWatching: () => void;
  attaching: boolean;
  /** 自分でつなぎ直すまで待っている。 */
  retry: ReturnType<typeof setTimeout> | undefined;
  /** 今はつなげないと、続けて断られた数。 */
  refusals: number;
  /** この時刻までの 1 度目だけ、人の操作としてつなぐ。あとは resumed で、人が操作するまで端末の大きさを変えない。 */
  actsUntil: number;
  /** つなぎ始めてから一覧で知らされた、端末の大きさ。変わるたびに届くので、つないだ返事にある大きさより確か。 */
  announced: Size | null;
  link: Link | null;
};

type Link = {
  readonly connection: HcConnection;
  readonly stream: AttachStream;
  /** core に伝えた、この画面に入る大きさ。 */
  told: Size;
  /** 端末の今の大きさ。core が決める。 */
  actual: Size;
  /** この画面にフォーカスがあると、core に伝えてある。 */
  toldFocus: boolean;
  /** 接続が切れたか、core が中継をやめたか、プログラムが終わった。こちらから離れただけなら false。 */
  cut: boolean;
};

/** 選んでからこれだけ経つと、同じ端末をほかの画面で使い始めているかもしれない。 */
const ACTS_MS = 5_000;
const REATTACH_MS = 1_000;

const encoder = new TextEncoder();

const sameSize = (a: Size, b: Size) => a.cols === b.cols && a.rows === b.rows;

/** 端末を 1 つ写して、打つところ。つなぐのは人が選んだ端末だけで、切れたら同じ端末につなぎ直す。 */
export class Pane {
  readonly #state = new Store<PaneState>({ kind: "empty" });
  readonly #screen: Screen;
  /** 開いている端末に、ファイルを送る。 */
  readonly files = new FileSender(this);
  readonly keys: BarKeys;
  readonly drafts = new Drafts();
  #choice: Choice | null = null;
  #fit: Size | null = null;
  #focused = false;
  #entered = 0;

  constructor(createScreen = (input: ScreenInput) => new Screen(input)) {
    this.#screen = createScreen({
      typed: (text) => this.keys.type(text),
      typedBytes: (bytes) => this.#act((stream) => stream.write(bytes)),
      pasted: (text) => this.paste(text),
      pastedFiles: (files) => this.files.send(files, this.target),
      focused: (focused) => this.#setFocused(focused),
      fitted: (size) => this.#setFit(size),
    });
    this.keys = new BarKeys(
      this.#screen,
      (text) => this.#write(text),
      (act) => this.afterComposing(act),
    );
  }

  get state(): Readable<PaneState> {
    return this.#state;
  }

  /** 端末に文字を入れた回数。矢印やマウスの報告は数えない。 */
  get entered(): number {
    return this.#entered;
  }

  /** 今選んでいる端末。別の端末を選ぶか、同じ端末を選び直すまで、同じオブジェクト。 */
  get target(): Target | null {
    return this.#choice?.target ?? null;
  }

  /** `container` に画面を置く。返した関数を呼ぶと外れる。つなぐのは、置いて大きさが決まってから。 */
  mount(container: HTMLElement): () => void {
    return this.#screen.mount(container);
  }

  focus(): void {
    this.#screen.focus();
  }

  /** 端末で変換中なら、文字が決まるのを待って、そうでなければその場で、`act` を呼ぶ。待つ間に別の端末に移ったら、呼ばない。 */
  afterComposing(act: () => void): void {
    const { target } = this;
    this.#screen.afterComposing(() => {
      if (this.target === target) act();
    });
  }

  /** 人が端末を選んだ。`resumed` は、ページを開き直す前に選んでいた端末に戻るとき。 */
  open(target: Target, resumed = false): void {
    const state = this.#state.get();
    if (
      (state.kind === "opening" || state.kind === "open" || state.kind === "reconnecting") &&
      state.target.machine === target.machine &&
      state.target.address === target.address
    ) {
      return;
    }
    this.#leave();
    const { machine } = target;
    const unwatchState = machine.state.subscribe(() => this.#attach(choice));
    const unwatchEvents = machine.onEvent((event) => this.#receive(choice, event));
    const choice: Choice = {
      target,
      stopWatching() {
        unwatchState();
        unwatchEvents();
      },
      attaching: false,
      retry: undefined,
      refusals: 0,
      actsUntil: resumed ? 0 : Date.now() + ACTS_MS,
      announced: null,
      link: null,
    };
    this.#choice = choice;
    this.#state.set({ kind: "opening", target });
    this.#attach(choice);
  }

  /** 見るのをやめる。端末は動き続ける。 */
  close(): void {
    this.#leave();
    this.#state.set({ kind: "empty" });
  }

  /** 見るのをやめて、画面ごと捨てる。 */
  dispose(): void {
    this.close();
    this.drafts.clear();
    this.#screen.dispose();
  }

  /** つながっていなければ、送らずに false を返す。つながってからも送らない。`before` は、貼り付ける前に打つ文字。 */
  paste(text: string, before = ""): boolean {
    return text === "" || this.#write(before + encodePaste(text, this.#screen.modes.bracketedPaste));
  }

  /** 入力欄に書いた、今の端末の文を貼り付ける。送れなければ、残して false を返す。 */
  sendDraft(): boolean {
    const { target } = this;
    if (!target) return false;
    // 終わりの改行は送らない。貼り付けの印を頼まないシェルでは、書きかけの文が動く。
    const text = this.drafts.read(target).replace(/\n\s*$/, "");
    if (!this.paste(text)) return false;
    const link = this.#choice?.link;
    if (text !== "" && link) void this.drafts.sent(target, text, arrival(link));
    else this.drafts.write(target, "");
    return true;
  }

  /** ほかの画面の大きさで写っている端末を、この画面の大きさにする。 */
  takeSize(): void {
    const link = this.#choice?.link;
    if (!link || !this.#fit) return;
    link.told = this.#fit;
    link.stream.resize(link.told.cols, link.told.rows);
  }

  #write(text: string): boolean {
    const sent = this.#act((stream) => stream.write(encoder.encode(text)));
    // ESC で始まるもののうち、文字が入るのは貼り付けだけ。
    if (sent && (!text.startsWith("\x1b") || text.startsWith("\x1b[200~"))) this.#entered++;
    this.#screen.scrollToBottom();
    return sent;
  }

  /** 人の操作を送る。core は最後に操作した画面に大きさを合わせるので、先に今の大きさを伝える。 */
  #act(send: (stream: AttachStream) => void): boolean {
    const link = this.#choice?.link;
    if (!link) return false;
    this.#tellSize(link);
    this.#tellFocus(link);
    send(link.stream);
    return true;
  }

  #tellSize(link: Link): void {
    if (this.#fit && !sameSize(link.told, this.#fit)) this.takeSize();
  }

  /** つなぎ直したら、人が次に操作したときに伝え直す。フォーカスも人の操作に数えられ、端末の大きさを変えるため。 */
  #tellFocus(link: Link): void {
    if (!this.#focused || link.toldFocus) return;
    link.toldFocus = true;
    link.stream.focus(true);
  }

  #setFocused(focused: boolean): void {
    this.#focused = focused;
    const link = this.#choice?.link;
    if (!link) return;
    if (focused) {
      this.#tellSize(link);
      this.#tellFocus(link);
    } else {
      link.toldFocus = false;
      link.stream.focus(false);
    }
  }

  #setFit(size: Size | null): void {
    this.#fit = size;
    if (!this.#choice) return;
    if (this.#choice.link) this.#settleSize(this.#choice, this.#choice.link);
    else this.#attach(this.#choice);
  }

  /** つなげるときだけつなぐ。つなげなければ、マシンの状態か画面の大きさが変わったときに、また呼ばれる。 */
  #attach(choice: Choice): void {
    const machine = choice.target.machine.state.get();
    const size = this.#fit;
    const { kind } = this.#state.get();
    if (kind === "ended" || kind === "refused") return;
    if (machine.kind !== "online" || !size || choice.attaching || choice.link) return;

    clearTimeout(choice.retry);
    const resumed = Date.now() >= choice.actsUntil || document.visibilityState === "hidden";
    choice.actsUntil = 0;
    choice.announced = null;
    choice.attaching = true;
    machine.connection
      .attach({
        terminal: choice.target.address,
        ...size,
        history: HISTORY_LINES,
        resumed,
        display: DISPLAY,
      })
      .then(
        (stream) => {
          choice.attaching = false;
          if (choice === this.#choice) this.#attached(choice, machine.connection, stream, size, resumed);
          else stream.close();
        },
        (error: Error) => {
          choice.attaching = false;
          if (choice === this.#choice) this.#refused(choice, error);
        },
      );
  }

  #attached(choice: Choice, connection: HcConnection, stream: AttachStream, told: Size, resumed: boolean): void {
    const actual = choice.announced ?? stream.terminal;
    const link: Link = { connection, stream, told, actual, toldFocus: false, cut: false };
    choice.link = link;
    choice.refusals = 0;
    this.#screen.show(stream);
    this.#screen.resize(link.actual);
    if (!resumed) this.#tellFocus(link);
    this.#settleSize(choice, link);
    // 返事と同じかたまりで終わりも届いていると、渡したその場で呼ばれるので、最後に渡す。
    stream.onClose((end) => {
      if (choice !== this.#choice) return;
      link.cut = true;
      this.#closed(choice, end);
    });
  }

  #closed(choice: Choice, end: ChannelEnd): void {
    const { target } = choice;
    choice.link = null;
    if (end.kind === "ended") return this.#state.set({ kind: "ended", target, reason: end });
    this.#state.set({ kind: "reconnecting", target });
    // 接続は生きたまま core が中継をやめた。つなぎ直すと、使える機能を決め直せる。
    if (end.kind === "detached") this.#attachLater(choice, REATTACH_MS);
  }

  #refused(choice: Choice, error: Error): void {
    const { target } = choice;
    if (error instanceof DisconnectedError) return this.#state.set({ kind: "reconnecting", target });
    const unavailable = error instanceof HcError && error.kind === "unavailable";
    if (!unavailable) return this.#state.set({ kind: "refused", target, error });
    this.#state.set({ kind: "unavailable", target });
    this.#attachLater(choice, retryDelay(choice.refusals++));
  }

  #attachLater(choice: Choice, ms: number): void {
    choice.retry = setTimeout(() => this.#attach(choice), ms);
  }

  #receive(choice: Choice, event: TerminalEvent): void {
    const { target, link } = choice;
    const size = sizeIn(event, target.address);
    if (size) choice.announced = size;
    if (link && size) {
      if (!sameSize(link.actual, size)) this.#screen.resize(size);
      link.actual = size;
      this.#settleSize(choice, link);
    }
    // 終わったかつなげなかった端末が、新しいシェルなどで戻ってきた。
    const { kind } = this.#state.get();
    const gone = kind === "ended" || kind === "refused" || kind === "unavailable";
    if (!link && gone && isBack(event, target.address)) {
      this.#state.set({ kind: "reconnecting", target });
      this.#attach(choice);
    }
  }

  /**
   * 画面の大きさが変わったら core に伝える。ただし、ほかの画面の大きさで写っている間は、
   * 人がこの画面を操作するまで伝えない。伝えると、ほかの人が使っている端末の大きさが変わる。
   */
  #settleSize(choice: Choice, link: Link): void {
    if (sameSize(link.actual, link.told)) this.#tellSize(link);
    const fitted = !this.#fit || sameSize(link.actual, this.#fit);
    const state = this.#state.get();
    if (state.kind === "open" && state.fitted === fitted) return;
    this.#state.set({ kind: "open", target: choice.target, fitted });
  }

  #leave(): void {
    const choice = this.#choice;
    this.#choice = null;
    this.keys.reset();
    choice?.stopWatching();
    clearTimeout(choice?.retry);
    choice?.link?.stream.close();
    this.#screen.clear();
  }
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
