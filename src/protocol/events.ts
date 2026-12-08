import type { Channel, ChannelEnd } from "./channel.ts";
import { ProtocolError } from "./errors.ts";
import { orNull, parseJson, readInteger, readRecord, readString } from "./json.ts";
import { LineBuffer } from "./line.ts";
import { readForeground, readLabels, readStatus, readTerminal, readTerminals, type Terminal } from "./model.ts";

/**
 * 端末の一覧に起きたこと。届いた順に手元の一覧へ当てはめると、core の一覧と同じになる。
 * この一覧には、snapshot も含めて、終わった端末も入る。`listTerminals` が返すのは動いている端末だけなので、
 * 画面で同じものを見せるなら `state === "live"` で選ぶ。
 */
export type TerminalEvent =
  /** 一覧を丸ごと入れ替える。購読の最初と、core がイベントを間引いたときに届く。 */
  | { readonly kind: "snapshot"; readonly terminals: readonly Terminal[] }
  /** 端末を足す。同じ address があれば入れ替える。`restarted` なら、つなぎ直すと新しいシェルが見える。 */
  | { readonly kind: "put"; readonly terminal: Terminal; readonly restarted: boolean }
  | { readonly kind: "update"; readonly address: string; readonly fields: Partial<Terminal> }
  | { readonly kind: "remove"; readonly address: string }
  /** ほかに何もなければ 15 秒ごとに届く。 */
  | { readonly kind: "heartbeat" };

/**
 * core が預かっている文書が書き換わった。中身は入っていないので、`getDocument` で読み直す。
 * snapshot に文書は入らず、切れている間の変化もあとから届かないので、snapshot が届いたときにも読み直す。
 */
export type DocumentEvent = {
  readonly kind: "document";
  readonly name: string;
  /** つないだ core の文書なら null。その core が足した別のマシンの文書なら、その core での、マシンの名前。 */
  readonly machine: string | null;
};

export type CoreEvent = TerminalEvent | DocumentEvent;

/** 画面が使わないイベントと、知らないイベントは null。 */
function readEvent(params: Record<string, unknown>): CoreEvent | null {
  const type = readString(params.type, "event.type");
  const data = () => readRecord(params.data, type);
  const update = (fields: Partial<Terminal>): TerminalEvent => ({
    kind: "update",
    address: readString(params.terminal, "event.terminal"),
    fields,
  });
  switch (type) {
    case "created":
    case "restarted":
      return { kind: "put", terminal: readTerminal(params.data, type), restarted: type === "restarted" };
    case "removed":
      return { kind: "remove", address: readString(params.terminal, "event.terminal") };
    case "lost":
      return update({ foreground: null });
    case "finished":
      return update({ state: "finished", foreground: null });
    case "status": {
      const { status, status_ms } = data();
      const fields = { status: readStatus(status, "status.status") };
      // 前の版の core は、時刻を送らない。知っている時刻を残す。
      if (status_ms === undefined) return update(fields);
      return update({ ...fields, statusMs: orNull(readInteger)(status_ms, "status.status_ms") });
    }
    case "turn":
      return update({ turn: readInteger(data().turn, "turn.turn") });
    case "title":
      return update({ title: readString(data().title, "title.title") });
    case "labels":
      return update({ labels: readLabels(data().labels, "labels.labels") });
    case "size":
      return update({ cols: readInteger(data().cols, "size.cols"), rows: readInteger(data().rows, "size.rows") });
    case "foreground":
      return update({ foreground: readForeground(params.data, "foreground") });
    case "doc":
      return {
        kind: "document",
        name: readString(data().name, "doc.name"),
        machine: orNull(readString)(params.machine, "doc.machine"),
      };
    default:
      return null;
  }
}

/** `events.subscribe` の channel。改行で区切った JSON が届く。 */
export class EventChannel implements Channel {
  readonly #lines = new LineBuffer();
  readonly #listener: (event: CoreEvent) => void;
  readonly #consumed: (bytes: number) => void;
  /** 手元の一覧がどこまでのイベントを含むか。 */
  #seq: number;
  #ended = false;

  constructor(seq: number, listener: (event: CoreEvent) => void, consumed: (bytes: number) => void) {
    this.#seq = seq;
    this.#listener = listener;
    this.#consumed = consumed;
  }

  receive(data: Uint8Array): void {
    let found = this.#lines.push(data);
    while (found) {
      this.#notify(readRecord(parseJson(found.line), "event"));
      // 受け手が接続を閉じた。
      if (this.#ended) return;
      found = this.#lines.push(found.rest);
    }
    this.#consumed(data.length);
  }

  end(end: ChannelEnd): void {
    // 一覧が黙って古くなるので、接続ごとやり直す。
    if (end.kind !== "disconnected") throw new ProtocolError("Only the event channel closed");
    this.#ended = true;
  }

  #notify(message: Record<string, unknown>): void {
    switch (message.method) {
      case "heartbeat":
        return this.#listener({ kind: "heartbeat" });
      case "missed": {
        const params = readRecord(message.params, "missed");
        this.#seq = readInteger(params.seq, "missed.seq");
        return this.#listener({ kind: "snapshot", terminals: readTerminals(params.terminals, "missed.terminals") });
      }
      case "event": {
        const params = readRecord(message.params, "event");
        if (readInteger(params.seq, "event.seq") <= this.#seq) return;
        const event = readEvent(params);
        if (event) this.#listener(event);
      }
    }
  }
}
