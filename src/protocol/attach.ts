import type { Channel, ChannelEnd } from "./channel.ts";
import type { Display, Frame } from "./frame.ts";
import type { Terminal } from "./model.ts";

export type AttachOptions = {
  /** `t7`、名前、`machine/t7`。 */
  readonly terminal: string;
  readonly cols: number;
  readonly rows: number;
  /** 最初に送ってもらう、画面より前の行数。 */
  readonly history?: number;
  /** 切れたあとのつなぎ直し。次に操作するまで、端末の大きさを変えない。 */
  readonly resumed?: boolean;
  readonly display?: Display;
};

/** つないだ端末。終わったあとに送る操作は、何もしない。 */
export interface AttachStream {
  /** つないだときの端末。大きさは、頼んだ大きさと違うことがある。 */
  readonly terminal: Terminal;
  /** 受け手は 1 つ。それまでに届いたものは、渡したときに順に届く。 */
  onData(listener: (data: Uint8Array) => void): void;
  /** 受け手は 1 つ。届いたデータを `onData` がすべて受け取ったあとに、1 度だけ呼ばれる。 */
  onClose(listener: (end: ChannelEnd) => void): void;
  /** 人が打ったものを送る。この端末を最後に操作した側になり、端末の大きさがこちらに合う。 */
  write(data: Uint8Array): void;
  /** 端末エミュレーターがプログラムの問い合わせに自分で返した応答を送る。人の操作には数えられない。 */
  reply(data: Uint8Array): void;
  resize(cols: number, rows: number): void;
  focus(focused: boolean): void;
  /** 画面に書き終えたバイト数を伝える。伝えないと 256 KiB で止まる。 */
  consumed(bytes: number): void;
  /** 見るのをやめる。端末は動き続ける。このあとデータは届かず、`onClose` は呼ばれる。 */
  close(): void;
}

type Phase =
  | { readonly kind: "open" }
  /** CLOSE を送り、返事を待っている。 */
  | { readonly kind: "closing" }
  | { readonly kind: "closed"; readonly end: ChannelEnd };

export class AttachChannel implements AttachStream, Channel {
  readonly terminal: Terminal;
  readonly #channel: number;
  readonly #automaticInput: boolean;
  readonly #send: (frame: Frame) => void;
  readonly #crash: (thrown: unknown) => void;
  #phase: Phase = { kind: "open" };
  /** まだ受け手に渡していないもの。CREDIT を返すまで core が止まるので、256 KiB を超えない。 */
  #unread: Uint8Array[] = [];
  #delivering = false;
  #onData: ((data: Uint8Array) => void) | null = null;
  #onClose: ((end: ChannelEnd) => void) | null = null;

  constructor(
    channel: number,
    terminal: Terminal,
    automaticInput: boolean,
    send: (frame: Frame) => void,
    crash: (thrown: unknown) => void,
  ) {
    this.#channel = channel;
    this.terminal = terminal;
    this.#automaticInput = automaticInput;
    this.#send = send;
    this.#crash = crash;
  }

  onData(listener: (data: Uint8Array) => void): void {
    this.#onData = listener;
    this.#deliver();
  }

  onClose(listener: (end: ChannelEnd) => void): void {
    this.#onClose = listener;
    this.#deliver();
  }

  write(data: Uint8Array): void {
    this.#sendIfOpen({ channel: this.#channel, kind: "data", data });
  }

  reply(data: Uint8Array): void {
    // 対応していない core は知らない kind を捨てるので、応答が消えないように DATA で送る。
    const kind = this.#automaticInput ? "automaticInput" : "data";
    this.#sendIfOpen({ channel: this.#channel, kind, data });
  }

  resize(cols: number, rows: number): void {
    this.#sendIfOpen({ channel: this.#channel, kind: "resize", cols, rows });
  }

  focus(focused: boolean): void {
    this.#sendIfOpen({ channel: this.#channel, kind: "focus", focused });
  }

  consumed(bytes: number): void {
    this.#sendIfOpen({ channel: this.#channel, kind: "credit", bytes });
  }

  close(): void {
    if (this.#phase.kind !== "open") return;
    this.#phase = { kind: "closing" };
    this.#unread = [];
    this.#send({ channel: this.#channel, kind: "close", reason: null });
  }

  receive(data: Uint8Array): void {
    if (this.#phase.kind !== "open") return;
    this.#unread.push(data);
    this.#deliver();
  }

  end(end: ChannelEnd): void {
    this.#phase = { kind: "closed", end };
    this.#deliver();
  }

  #sendIfOpen(frame: Frame): void {
    if (this.#phase.kind === "open") this.#send(frame);
  }

  #deliver(): void {
    // onData の中から接続を閉じるなどして、また呼ばれた。続きは、onData から戻ったあとに外側が渡す。
    if (this.#delivering) return;
    this.#delivering = true;
    while (this.#onData) {
      const data = this.#unread.shift();
      if (!data) break;
      try {
        this.#onData(data);
      } catch (error) {
        this.#unread = [];
        this.#crash(error);
      }
    }
    this.#delivering = false;
    if (this.#phase.kind !== "closed" || this.#unread.length > 0 || !this.#onClose) return;
    const listener = this.#onClose;
    this.#onClose = null;
    try {
      listener(this.#phase.end);
    } catch (error) {
      this.#crash(error);
    }
  }
}
