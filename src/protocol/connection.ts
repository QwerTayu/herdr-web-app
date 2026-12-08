import { AttachChannel, type AttachOptions, type AttachStream } from "./attach.ts";
import type { Channel } from "./channel.ts";
import { DisconnectedError, ProtocolError } from "./errors.ts";
import { type CoreEvent, EventChannel } from "./events.ts";
import { type Display, encodeFrame, type Frame, FrameDecoder } from "./frame.ts";
import { parseJson, readInteger, readRecord } from "./json.ts";
import { LineBuffer } from "./line.ts";
import {
  type AddedMachine,
  type ExecResult,
  type Hello,
  readAddedMachines,
  readExecResult,
  readHello,
  readTerminal,
  readTerminals,
  type Terminal,
} from "./model.ts";
import { type PutOptions, putInPieces, putWhole } from "./put.ts";
import { encodeRequest, readReply } from "./rpc.ts";

const GENERATION = 1;
const HELLO_ID = 0;

/**
 * 通り道に 1 度に渡す大きさ。大きなフレームを遅い回線で送る間も、少しずつ相手に届くようにする。
 * Hub は、3 分の間に 1 つも届かないと、ブラウザがいなくなったとみなす。
 */
const SEND_BYTES = 64 * 1024;

/** `hc connect` とつながったバイト列の通り道。送れる状態になってから `HcConnection.open` に渡す。 */
export interface Transport {
  /** 呼んだ順に送る。閉じたあとは捨て、例外を出さない。 */
  send(bytes: Uint8Array<ArrayBuffer>): void;
  /** 何度呼んでもよい。 */
  close(): void;
  /** 1 度だけ呼ばれる。届いた順に `receive` へ渡し、閉じたら `closed` を呼ぶ。 */
  listen(receiver: TransportReceiver): void;
}

export interface TransportReceiver {
  /** 渡したあとで、`bytes` の中身を書き換えない。 */
  receive(bytes: Uint8Array): void;
  closed(reason: string): void;
}

export type ExecOptions = {
  /** 動かすフォルダ。なければ core のフォルダ。 */
  readonly cwd?: string;
  /** 秒。過ぎたら、それが始めたものごと終わらせる。なければ 60 秒。 */
  readonly timeout?: number;
  readonly env?: Readonly<Record<string, string>>;
};

export type RunOptions = {
  /** 空なら、そのマシンのシェル。 */
  readonly argv: readonly string[];
  readonly cwd?: string;
  readonly labels: Readonly<Record<string, string>>;
  /** core が落ちても、同じ住所で戻す。 */
  readonly keep: boolean;
  /** なければ、200 列 120 行で始まる。 */
  readonly size?: { readonly cols: number; readonly rows: number };
  /** プログラムが色や文字の大きさを聞いたときの答え。 */
  readonly display?: Display;
};

/** `value` の中身は確かめていない。`version` は、`doc.set` で書き換えるときに渡すもの。 */
export type StoredDocument = { readonly value: unknown; readonly version: number };

type State =
  | { readonly kind: "awaitingHello"; readonly line: LineBuffer }
  | { readonly kind: "framed"; readonly decoder: FrameDecoder; readonly connection: HcConnection }
  | { readonly kind: "closed" };

type Call = { resolve(result: unknown): void; reject(error: Error): void };

/** framed mode の接続 1 本。切れたらそれきりで、つなぎ直すときは新しく `open` する。 */
export class HcConnection {
  readonly hello: Hello;
  /** 切れたら、そのわけで解決する。reject はしない。受け手が例外を出したときも、その例外で切る。 */
  readonly closed: Promise<Error>;

  readonly #transport: Transport;
  readonly #send = (frame: Frame): void => this.#write(encodeFrame(frame));
  readonly #fail: (error: Error) => void;
  /** 受け手の例外で切る。もう切れていれば `closed` では伝わらないので、待つ人のいない reject にして実行環境に報告させる。 */
  readonly #crash = (thrown: unknown): void => {
    if (this.#closedBy) void Promise.reject(thrown);
    else this.#fail(toError(thrown));
  };
  readonly #resolveClosed: (error: Error) => void;
  #closedBy: Error | null = null;
  #nextId = HELLO_ID + 1;
  #wholePuts = 0;
  /** 1 度に送ったものが、すべて終わるまで。 */
  #wholePutsDone: Promise<unknown> = Promise.resolve();
  readonly #calls = new Map<number, Call>();
  readonly #channels = new Map<number, Channel>();
  /**
   * まだ開いていない channel に届いたフレーム。`events.subscribe` では、返事より先にイベントが届くことがある。
   * 断られた attach の CLOSE のように、開かれないまま残るものもある。番号は使い回されないので、ほかに混ざらない。
   */
  readonly #early = new Map<number, Frame[]>();

  /** hello を送って framed mode に切り替える。 */
  static open(transport: Transport): Promise<HcConnection> {
    const { promise, resolve, reject } = Promise.withResolvers<HcConnection>();
    let state: State = { kind: "awaitingHello", line: new LineBuffer() };

    const fail = (error: Error) => {
      const before = state;
      if (before.kind === "closed") return;
      state = { kind: "closed" };
      transport.close();
      if (before.kind === "framed") before.connection.#end(error);
      else reject(error);
    };

    const receive = (bytes: Uint8Array): void => {
      switch (state.kind) {
        case "awaitingHello": {
          const found = state.line.push(bytes);
          if (!found) return;
          const connection = new HcConnection(readHelloReply(found.line), transport, fail);
          state = { kind: "framed", decoder: new FrameDecoder(), connection };
          resolve(connection);
          return receive(found.rest);
        }
        case "framed": {
          // 受け手が接続を閉じると、繰り返しの途中で state が変わる。
          const { decoder, connection } = state;
          for (const frame of decoder.push(bytes)) connection.#receive(frame);
          return;
        }
        case "closed":
          return;
      }
    };

    transport.listen({
      receive(bytes) {
        try {
          receive(bytes);
        } catch (error) {
          fail(toError(error));
        }
      },
      closed: (reason) => fail(new DisconnectedError(reason)),
    });
    const hello = encodeRequest(HELLO_ID, "hello", { generation: GENERATION, framed: true });
    transport.send(Uint8Array.of(...hello, 0x0a));
    return promise;
  }

  private constructor(hello: Hello, transport: Transport, fail: (error: Error) => void) {
    const { promise, resolve } = Promise.withResolvers<Error>();
    this.hello = hello;
    this.closed = promise;
    this.#resolveClosed = resolve;
    this.#transport = transport;
    this.#fail = fail;
  }

  /** 結果は確かめていないので、呼んだ側で型に直す。 */
  call(method: string, params: object = {}): Promise<unknown> {
    return this.#call(method, params, (result) => result);
  }

  listTerminals(): Promise<Terminal[]> {
    return this.call("terminal.list").then((result) =>
      readTerminals(readRecord(result, "terminal.list").terminals, "terminal.list.terminals"),
    );
  }

  /** つないだ core が足した、別のマシン。今つながっていないものも含む。 */
  listMachines(): Promise<AddedMachine[]> {
    return this.call("machine.list").then((result) =>
      readAddedMachines(readRecord(result, "machine.list").machines, "machine.list.machines"),
    );
  }

  attach(options: AttachOptions): Promise<AttachStream> {
    return this.#call("terminal.attach", options, (result) => {
      const reply = readRecord(result, "terminal.attach");
      const channel = readInteger(reply.channel, "terminal.attach.channel");
      const terminal = readTerminal(reply.terminal, "terminal.attach.terminal");
      // core と、その先のマシンまでの途中が、どちらも対応しているときだけ使える。
      const automaticInput = this.hello.features.includes("automatic_input") && reply.automatic_input === true;
      const stream = new AttachChannel(channel, terminal, automaticInput, this.#send, this.#crash);
      this.#open(channel, stream);
      return stream;
    });
  }

  /**
   * つないだ core のマシンで、端末なしにプログラムを 1 つ動かす。`argv` はシェルを通さずにそのまま動かすので、
   * 人が入れた文字は、argv の 1 つの要素としてだけ渡す。0 でない終了コードと時間切れも、断りではなく答えに入る。
   *
   * channel を開かないので、返事が読めなくても、この呼び出しだけを断る（接続は閉じない）。
   */
  exec(argv: readonly string[], { cwd, timeout, env }: ExecOptions = {}): Promise<ExecResult> {
    return this.call("machine.exec", { argv, cwd, timeout, env }).then((result) => readExecResult(result, "machine.exec"));
  }

  /**
   * 端末にラベルを書く。`labels` は名前と中身で、同じ名前があれば書き換える。中身が空の名前は消す。
   * 書けたかどうかだけを見るので、答えは読まない。返事が読めなくても、接続は閉じない。
   */
  label(terminal: string, labels: Readonly<Record<string, string>>): Promise<void> {
    return this.call("terminal.label", { terminal, labels }).then(() => undefined);
  }

  /** つないだ core のマシンで、端末を始める。始めた端末を返す。返事が読めなくても、接続は閉じない。 */
  run(options: RunOptions): Promise<Terminal> {
    return this.call("terminal.run", options).then((result) => readTerminal(result, "terminal.run"));
  }

  /** つないだ core が預かっている文書。書かれたことがなければ、`value` は null で `version` は 0。 */
  getDocument(name: string): Promise<StoredDocument> {
    return this.call("doc.get", { name }).then((result) => {
      const document = readRecord(result, "doc.get");
      return { value: document.value ?? null, version: readInteger(document.version, "doc.get.version") };
    });
  }

  /**
   * 端末の一覧と、そのあとの変化、文書の変化を受け取る。`listener` には最初に snapshot が届く。
   * 接続が切れるまで続く。
   *
   * 何も絞らずに購読する。`docs` で文書を名指しすると、端末の変化が届かなくなり、snapshot の端末も空になる。
   */
  subscribe(listener: (event: CoreEvent) => void): Promise<void> {
    return this.#call("events.subscribe", {}, (result) => {
      const reply = readRecord(result, "events.subscribe");
      const channel = readInteger(reply.channel, "events.subscribe.channel");
      const seq = readInteger(reply.seq, "events.subscribe.seq");
      const terminals = readTerminals(reply.terminals, "events.subscribe.terminals");
      listener({ kind: "snapshot", terminals });
      this.#open(channel, new EventChannel(seq, listener, (bytes) => this.#send({ channel, kind: "credit", bytes })));
    });
  }

  /**
   * 端末のそばに、端末と一緒に消えるファイルを置く。何も打たない。
   * 置いた場所（端末のあるマシンでのパス）を返す。途中でやめたら null。
   * 1 度に送るしかないものは、前に 1 度に送ったものが終わってから送る。
   */
  async put(options: PutOptions): Promise<string | null> {
    const call = (method: string, params: object) => this.call(method, params);
    // かたまりに分けて送れるのは、つないだ core の端末だけ。その先のマシンの端末には、1 度に送るしかない。
    const inPieces = this.hello.features.includes("put_chunks") && !options.terminal.includes("/");
    if (inPieces) return putInPieces(call, options);
    this.#wholePuts++;
    // やめても送り終わるまで続くので、待たずに次を送ると、8 MB のフレームがいくつも並び、その間は何も打てない。
    const putting = this.#wholePutsDone.then(() => (options.signal.aborted ? null : putWhole(call, options)));
    this.#wholePutsDone = putting.catch(() => {});
    try {
      return await putting;
    } finally {
      this.#wholePuts--;
    }
  }

  /** 大きなフレームを送っていて、そのあとに呼んだものの返事が、しばらく来ないことがある。 */
  get isClogged(): boolean {
    return this.#wholePuts > 0;
  }

  close(): void {
    this.#fail(new DisconnectedError("Closed from this side"));
  }

  /**
   * `read` は、返事のフレームを読んだその場で呼ばれる。同じかたまりの次のフレームより先に channel を用意できる。
   * `read` が例外を出すと、core に開いたままの channel が残るので、呼び出しを断るだけでなく接続も閉じる。
   */
  #call<T>(method: string, params: object, read: (result: unknown) => T): Promise<T> {
    return new Promise((resolve, reject) => {
      if (this.#closedBy) throw this.#closedBy;
      const id = this.#nextId++;
      const request = encodeFrame({ channel: 0, kind: "data", data: encodeRequest(id, method, params) });
      this.#calls.set(id, {
        resolve(result) {
          try {
            resolve(read(result));
          } catch (error) {
            reject(error);
            throw error;
          }
        },
        reject,
      });
      this.#write(request);
    });
  }

  #write(bytes: Uint8Array<ArrayBuffer>): void {
    for (let at = 0; at < bytes.length; at += SEND_BYTES) this.#transport.send(bytes.subarray(at, at + SEND_BYTES));
  }

  #open(number: number, channel: Channel): void {
    this.#channels.set(number, channel);
    const early = this.#early.get(number) ?? [];
    this.#early.delete(number);
    for (const frame of early) this.#receive(frame);
  }

  #receive(frame: Frame): void {
    if (this.#closedBy) return;
    if (frame.channel === 0) {
      if (frame.kind === "data") this.#settle(parseJson(frame.data));
      return;
    }
    const channel = this.#channels.get(frame.channel);
    if (!channel) {
      // 両側が同時に閉じると、終わった channel にもう 1 つ届く CLOSE も、ここに来る。
      this.#early.set(frame.channel, [...(this.#early.get(frame.channel) ?? []), frame]);
    } else if (frame.kind === "data") {
      channel.receive(frame.data);
    } else if (frame.kind === "close") {
      this.#channels.delete(frame.channel);
      channel.end(frame.reason ? { kind: "ended", ...frame.reason } : { kind: "detached" });
    }
  }

  #settle(message: unknown): void {
    const reply = readReply(message);
    if (!reply) return;
    const call = this.#calls.get(reply.id);
    this.#calls.delete(reply.id);
    if (reply.ok) call?.resolve(reply.result);
    else call?.reject(reply.error);
  }

  #end(error: Error): void {
    this.#closedBy = error;
    this.#resolveClosed(error);
    const calls = [...this.#calls.values()];
    const channels = [...this.#channels.values()];
    this.#calls.clear();
    this.#channels.clear();
    this.#early.clear();
    for (const call of calls) call.reject(error);
    for (const channel of channels) channel.end({ kind: "disconnected", error });
  }
}

function toError(thrown: unknown): Error {
  return thrown instanceof Error ? thrown : new Error(String(thrown));
}

function readHelloReply(line: Uint8Array): Hello {
  const reply = readReply(parseJson(line));
  if (reply?.id !== HELLO_ID) throw new ProtocolError("The first line isn't the hello reply");
  if (!reply.ok) throw reply.error;
  if (readRecord(reply.result, "hello").framed !== true) throw new ProtocolError("Didn't switch to framed mode");
  return readHello(reply.result, "hello");
}
