// Hub と、その先の herdr-core の代わり。ブラウザの WebSocket と fetch の形をしていて、届いたフレームを読んで答える。
import { vi } from "vitest";
import { encodeFrame, type Frame, FrameDecoder, LAYOUT_DOCUMENT, type Terminal } from "../../protocol/index.ts";

const encode = (text: string) => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

function decodeBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function terminal(address: string, fields: Partial<Terminal> = {}): Terminal {
  return {
    address,
    name: null,
    title: "",
    cwd: "/home/user",
    argv: ["bash"],
    foreground: null,
    state: "live",
    status: null,
    statusMs: null,
    turn: 0,
    parent: null,
    labels: {},
    cols: 200,
    rows: 120,
    ...fields,
  };
}

export type Attach = {
  readonly terminal: string;
  readonly cols: number;
  readonly rows: number;
  readonly resumed: boolean;
  readonly channel: number;
  /** 返事をする。端末の大きさは、決めなければ頼まれたとおりになる。 */
  accept(size?: { cols: number; rows: number }): void;
  refuse(kind: string): void;
};

/** 端末のそばに置かれたファイル。 */
export class FakeFiles {
  /** 置き終わったもの。 */
  readonly landed: { readonly terminal: string; readonly name: string; readonly path: string; readonly bytes: Uint8Array }[] = [];
  /** 届いたバイト数。途中までのものも数える。 */
  received = 0;
  /** true の間は、届いたかたまりに答えない。名前を入れると、そのメソッドにだけ答えない。`release` で、まとめて答える。 */
  holding: boolean | `terminal.put_${"begin" | "finish"}` = false;
  #held: (() => void)[] = [];
  /** 断るわけ。 */
  refuse: { readonly kind: string; readonly message: string } | null = null;
  readonly #unfinished = new Map<string, { readonly terminal: string; readonly name: string; bytes: Uint8Array }>();

  get unfinished(): number {
    return this.#unfinished.size;
  }

  release(): void {
    const held = this.#held;
    this.#held = [];
    this.holding = false;
    for (const answer of held) answer();
  }

  receive(method: string, params: object, reply: (body: object) => void): void {
    const refused = this.refuse && { error: { code: -32000, message: this.refuse.message, data: { kind: this.refuse.kind, hint: "" } } };
    const body = refused ?? this.#answer(method, params);
    const held = this.holding === true ? /put(_chunk)?$/.test(method) : this.holding === method;
    if (held) this.#held.push(() => reply(body));
    else reply(body);
  }

  /** 本物の core と同じに答える。 */
  #answer(method: string, params: { [key: string]: any }): object {
    const put = this.#unfinished.get(params.transfer);
    switch (method) {
      case "terminal.put": {
        const bytes = decodeBase64(params.data);
        this.received += bytes.length;
        return this.#land(params.terminal, params.name, bytes);
      }
      case "terminal.put_begin":
        this.#unfinished.set(params.transfer, { terminal: params.terminal, name: params.name, bytes: new Uint8Array() });
        return { result: { transfer: params.transfer } };
      case "terminal.put_chunk": {
        if (!put || put.bytes.length !== params.offset) throw new Error("A chunk that isn't the continuation arrived");
        const piece = decodeBase64(params.data);
        this.received += piece.length;
        const bytes = new Uint8Array(put.bytes.length + piece.length);
        bytes.set(put.bytes);
        bytes.set(piece, put.bytes.length);
        put.bytes = bytes;
        return { result: { bytes: bytes.length } };
      }
      case "terminal.put_finish":
        if (!put) throw new Error("Finished a file that wasn't started");
        this.#unfinished.delete(params.transfer);
        return this.#land(put.terminal, put.name, put.bytes);
      case "terminal.put_abort":
        this.#unfinished.delete(params.transfer);
        return { result: {} };
    }
    throw new Error(method);
  }

  #land(terminal: string, name: string, bytes: Uint8Array): object {
    // 英数字と . - _ のほかは 1 文字ずつ _ に変わり、同じ名前には番号が付く。
    const safe = [...name].map((char) => (/[A-Za-z0-9._-]/.test(char) ? char : "_")).join("");
    const same = this.landed.filter((file) => file.terminal === terminal && file.name === name).length;
    const path = `/state/files/${terminal}/${same === 0 ? safe : safe.replace(/(\.[^.]*)?$/, `-${same + 1}$1`)}`;
    this.landed.push({ terminal, name, path, bytes });
    return { result: { path, bytes: bytes.length } };
  }
}

type Reply = (body: object) => void;

/** `key=value` のオブジェクト。配列も、文字列でない中身も、本物の core は断る。渡さなくてもよい。 */
function isLabels(value: unknown): value is Readonly<Record<string, string>> {
  if (value === undefined) return true;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return Object.values(value).every((each) => typeof each === "string");
}

/** 文字列の配列。`argv` は、文のまま渡すと本物の core が断る。渡さなくてもよい。 */
const isWords = (value: unknown): boolean => value === undefined || (Array.isArray(value) && value.every((each) => typeof each === "string"));

/** `cols`・`rows` の uint16。 */
const isCells = (value: unknown): boolean => typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 65535;

/** 本物の core が、形の合わない params を断るときの返事。 */
const invalidParams = (hint: string) => ({ error: { code: -32602, message: "Invalid params", data: { kind: "invalid_params", hint } } });

/** core が預かっている、Herdr アプリの並びの文書。はじめは書かれていない。 */
export class FakeLayout {
  #value: unknown = null;
  #version = 0;
  /** core が足したマシン。`machine.list` の答えの形。 */
  machines: readonly object[] = [];
  /** 断るわけ。 */
  refuse: string | null = null;
  /** true の間は、頼まれても答えず、答えを `held` に貯める。中身は、頼まれたときのもの。 */
  holding = false;
  readonly held: (() => void)[] = [];

  /** 版を決めなければ、1 つ増える。 */
  write(value: unknown, version = this.#version + 1): void {
    this.#value = value;
    this.#version = version;
  }

  get version(): number {
    return this.#version;
  }

  receive(name: unknown, reply: Reply): void {
    const known = name === LAYOUT_DOCUMENT;
    const result = { value: known ? this.#value : null, version: known ? this.#version : 0 };
    const body = this.refuse ? { error: { code: -32000, message: "no", data: { kind: this.refuse } } } : { result };
    if (this.holding) this.held.push(() => reply(body));
    else reply(body);
  }
}

/** `machine.exec` に答える。答えは、JSON-RPC の `result` か `error` を持つもの。 */
export type FakeExec = (params: { readonly argv: readonly string[]; readonly on?: string }) => Promise<object>;

/** `machine.exec` への答え方。`hold` なら、`release` まで答えない。 */
export type ExecAnswer =
  | { readonly code: number | null; readonly stdout?: string; readonly stderr?: string; readonly timedOut?: boolean; readonly truncated?: boolean }
  | { readonly refuse: string }
  | "hold";

export type ExecCall = {
  /** 頼まれた接続の、Hub でのマシンの名前。 */
  readonly machine: string;
  readonly argv: readonly string[];
  readonly cwd?: string | undefined;
  readonly timeout?: number | undefined;
};

const encodeBase64 = (text: string) => btoa(String.fromCharCode(...encode(text)));

/** core が動かすプログラム。答え方は、テストが `answer` で決める。決めなければ、どれも始められない。 */
export class FakeExecs {
  readonly calls: ExecCall[] = [];
  answer: (call: ExecCall) => ExecAnswer = () => ({ refuse: "spawn_failed" });
  /** 同時に動かせる数。本物の core と同じに、超えた分は kind が "unavailable" の断りで返す。null なら断らない。 */
  limit: number | null = null;
  /** 答えるまでのミリ秒。本物のプログラムのように、動いている間を作る。 */
  ms = 0;
  /** 同時に動いていた数の最大。 */
  most = 0;
  #running = 0;
  #held: (() => void)[] = [];

  /** 待たせていたものに、今の `answer` で答える。 */
  release(): void {
    const held = this.#held;
    this.#held = [];
    for (const answer of held) answer();
  }

  receive(machine: string, params: Omit<ExecCall, "machine">, reply: Reply): void {
    const call = { machine, argv: params.argv, cwd: params.cwd, timeout: params.timeout };
    this.calls.push(call);
    if (this.limit !== null && this.#running >= this.limit) {
      const busy = { kind: "unavailable", hint: "try again when one is done" };
      return reply({ error: { code: -32000, message: `${this.limit} execs are running already`, data: busy } });
    }
    this.#running++;
    this.most = Math.max(this.most, this.#running);
    const finish = (body: object) => {
      this.#running--;
      reply(body);
    };
    const respond = (answer: ExecAnswer) => {
      if (answer === "hold") return void this.#held.push(() => respond(this.answer(call)));
      if ("refuse" in answer) return finish({ error: { code: -32000, message: answer.refuse, data: { kind: answer.refuse, hint: "" } } });
      const { code, stdout = "", stderr = "", timedOut = false, truncated = false } = answer;
      finish({ result: { code, stdout: encodeBase64(stdout), stderr: encodeBase64(stderr), timed_out: timedOut, truncated, ms: 1 } });
    };
    if (this.ms > 0) setTimeout(() => respond(this.answer(call)), this.ms);
    else respond(this.answer(call));
  }
}

export type RunCall = {
  /** 頼まれた接続の、Hub でのマシンの名前。 */
  readonly machine: string;
  readonly argv: readonly string[];
  readonly cwd?: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly keep: boolean;
  readonly size?: { readonly cols: number; readonly rows: number };
  readonly display?: unknown;
};

/** core が始めた端末。`created` のイベントも送る。 */
export class FakeRuns {
  readonly calls: RunCall[] = [];
  /** 断るわけ。 */
  refuse: string | null = null;
  #next = 100;

  start(params: RunCall): Terminal | null {
    this.calls.push(params);
    if (this.refuse) return null;
    const { cols = 200, rows = 120 } = params.size ?? {};
    return terminal(`t${this.#next++}`, { argv: [...params.argv], cwd: params.cwd ?? "/", labels: params.labels, cols, rows });
  }
}

/** つながった先の core の様子。 */
type FakeCore = Pick<FakeHub, "terminals" | "silent" | "refuseHello" | "files"> &
  Partial<Pick<FakeHub, "layout" | "runs">> & { readonly exec?: FakeExec | FakeExecs };

export class FakeSocket extends EventTarget {
  static readonly OPEN = 1;
  readonly machine: string;
  readonly #hub: FakeCore;
  readonly #layout: FakeLayout;
  readyState = 0;
  closedByPage = false;
  binaryType = "blob";

  /** hello の行を読むまでは、フレームではない。 */
  #framed = false;
  readonly #decoder = new FrameDecoder();
  /** channel 0 の JSON-RPC のほかに、画面が送ったフレーム。 */
  readonly frames: Frame[] = [];
  readonly calls: string[] = [];
  readonly attaches: Attach[] = [];
  /** `terminal.label` で書かれたラベル。届いた順。 */
  readonly labelled: { readonly terminal: string; readonly labels: Readonly<Record<string, string>> }[] = [];
  #nextChannel = 2;
  #seq = 1;

  constructor(url: URL | string, hub: FakeCore) {
    super();
    this.machine = new URL(url).pathname.replace("/ws/", "");
    this.#hub = hub;
    this.#layout = hub.layout ?? new FakeLayout();
  }

  open(): void {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }

  /** 向こうか、途中の回線が切れた。 */
  drop(code = 1006): void {
    this.readyState = 3;
    this.dispatchEvent(Object.assign(new Event("close"), { code }));
  }

  /** ページが閉じた。通じていない回線では close がなかなか届かないので、届けるのはテストに任せる。 */
  close(): void {
    this.closedByPage = true;
    if (this.readyState < 2) this.readyState = 2;
  }

  send(bytes: Uint8Array): void {
    if (this.#hub.silent) return;
    if (!this.#framed) {
      this.#framed = true;
      const hello = JSON.parse(decode(bytes));
      const features = ["automatic_input", "put_chunks"];
      const result = { generation: 1, version: "0", core: { id: `core-${this.machine}`, name: this.machine }, framed: true, features };
      const reply = this.#hub.refuseHello
        ? { jsonrpc: "2.0", id: hello.id, error: { code: -32000, message: "no", data: { kind: this.#hub.refuseHello } } }
        : { jsonrpc: "2.0", id: hello.id, result };
      this.#deliver(encode(`${JSON.stringify(reply)}\n`));
      return;
    }
    for (const frame of this.#decoder.push(bytes)) {
      if (frame.channel === 0 && frame.kind === "data") this.#answer(JSON.parse(decode(frame.data)));
      else this.frames.push(frame);
    }
  }

  /** その channel に届いたフレームから、打鍵と CREDIT を読みやすい形で取り出す。 */
  typed(channel: number): string {
    const data = this.frames.filter((frame) => frame.channel === channel && frame.kind === "data");
    return data.map((frame) => (frame.kind === "data" ? decode(frame.data) : "")).join("");
  }

  credit(channel: number): number {
    return this.frames.reduce((sum, frame) => {
      return frame.channel === channel && frame.kind === "credit" ? sum + frame.bytes : sum;
    }, 0);
  }

  data(channel: number, text: string): void {
    this.#frame({ channel, kind: "data", data: encode(text) });
  }

  end(channel: number, reason: { reason: string; exitCode: number | null; signal: number | null } | null): void {
    this.#frame({ channel, kind: "close", reason });
  }

  event(type: string, address: string, data: unknown): void {
    const params = { seq: ++this.#seq, type, terminal: address, data };
    this.data(1, `${JSON.stringify({ jsonrpc: "2.0", method: "event", params })}\n`);
  }

  /** アプリか、ほかのものが、文書を書き換えた。`machine` は、この core が足した別のマシンの文書のとき。 */
  documentChanged(name = LAYOUT_DOCUMENT, machine?: string): void {
    const params = { seq: ++this.#seq, type: "doc", data: { name, version: this.#layout.version }, machine };
    this.data(1, `${JSON.stringify({ jsonrpc: "2.0", method: "event", params })}\n`);
  }

  /** core がイベントを間引いたか、足したマシンとつながり直した。 */
  missed(): void {
    const params = { seq: ++this.#seq, terminals: this.#hub.terminals };
    this.data(1, `${JSON.stringify({ jsonrpc: "2.0", method: "missed", params })}\n`);
  }

  heartbeat(): void {
    this.data(1, `${JSON.stringify({ jsonrpc: "2.0", method: "heartbeat", params: { seq: this.#seq } })}\n`);
  }

  #answer(request: { id: number; method: string; params: Record<string, unknown> }): void {
    this.calls.push(request.method);
    const reply = (body: object) =>
      this.#frame({ channel: 0, kind: "data", data: encode(JSON.stringify({ jsonrpc: "2.0", id: request.id, ...body })) });
    if (request.method === "server.status") reply({ result: {} });
    if (request.method === "doc.get") {
      if (typeof request.params.name !== "string") return reply(invalidParams("doc.get needs name"));
      this.#layout.receive(request.params.name, reply);
    }
    if (request.method === "machine.list") reply({ result: { machines: this.#layout.machines } });
    if (request.method.startsWith("terminal.put")) this.#hub.files.receive(request.method, request.params, reply);
    if (request.method === "machine.exec") {
      if (!isWords(request.params.argv)) return reply(invalidParams("machine.exec takes argv, an array of strings"));
      const exec = this.#hub.exec;
      // ビューアーのテストは答えを組み立てる関数、「+」のテストは答え方を決める FakeExecs を渡す。
      if (typeof exec === "function") void exec(request.params as Parameters<FakeExec>[0]).then(reply);
      else if (exec) exec.receive(this.machine, request.params as Omit<ExecCall, "machine">, reply);
      else reply({ error: { code: -32601, message: "method not found", data: { kind: "invalid_params", hint: "" } } });
    }
    if (request.method === "terminal.run") {
      const { argv, labels } = request.params;
      if (!isWords(argv) || !isLabels(labels)) return reply(invalidParams("terminal.run takes argv, an array of strings, and labels, an object of strings"));
      const runs = this.#hub.runs ?? new FakeRuns();
      const started = runs.start({ ...(request.params as Omit<RunCall, "machine">), machine: this.machine });
      if (!started) return reply({ error: { code: -32000, message: runs.refuse, data: { kind: runs.refuse, hint: "" } } });
      this.#hub.terminals = [...this.#hub.terminals, started];
      reply({ result: started });
      this.event("created", started.address, started);
    }
    // ラベルを覚えて、アプリや core が書いたときと同じ event を流す。
    // `hc schema` の terminal.label のとおり、`labels` は名前と中身のオブジェクトで、中身が空のものは消す。
    if (request.method === "terminal.label") {
      const { terminal: address, labels } = request.params as { terminal: unknown; labels: unknown };
      if (typeof address !== "string" || labels === undefined || !isLabels(labels)) {
        return reply(invalidParams("terminal.label takes terminal and labels, an object of strings"));
      }
      this.labelled.push({ terminal: address, labels: { ...labels } });
      const found = this.#hub.terminals.find((each) => each.address === address);
      if (!found) return reply({ error: { code: -32000, message: "terminal_unknown", data: { kind: "terminal_unknown", hint: "" } } });
      const merged = { ...found.labels };
      for (const [name, value] of Object.entries(labels)) {
        if (value === "") delete merged[name];
        else merged[name] = value;
      }
      this.#hub.terminals = this.#hub.terminals.map((each) => (each.address === address ? { ...each, labels: merged } : each));
      reply({ result: {} });
      this.event("labels", address, { labels: merged });
    }
    if (request.method === "events.subscribe") {
      reply({ result: { channel: 1, seq: this.#seq, terminals: this.#hub.terminals } });
    }
    if (request.method === "terminal.attach") {
      const { terminal: address, cols, rows, resumed } = request.params as Attach;
      if (typeof address !== "string" || !isCells(cols) || !isCells(rows)) {
        return reply(invalidParams("terminal.attach takes terminal, and cols and rows in 0…65535"));
      }
      const channel = this.#nextChannel++;
      this.attaches.push({
        terminal: address,
        cols,
        rows,
        resumed,
        channel,
        accept: (size = { cols, rows }) =>
          reply({ result: { channel, terminal: terminal(address, size), automatic_input: true } }),
        refuse: (kind) => reply({ error: { code: -32000, message: kind, data: { kind, hint: "" } } }),
      });
    }
  }

  #frame(frame: Frame): void {
    this.#deliver(encodeFrame(frame));
  }

  #deliver(bytes: Uint8Array): void {
    this.dispatchEvent(Object.assign(new Event("message"), { data: Uint8Array.from(bytes).buffer }));
  }
}

export class FakeHub {
  readonly sockets: FakeSocket[] = [];
  terminals: Terminal[] = [];
  /** 送ったものが届かず、返事も来ない。回線は開いたままに見える。 */
  silent = false;
  refuseHello: string | null = null;
  readonly files = new FakeFiles();
  readonly layout = new FakeLayout();
  readonly exec = new FakeExecs();
  readonly runs = new FakeRuns();
  /** `GET /api/machines` の答え。 */
  machines: () => Promise<Partial<Response>> = async () => ({ ok: true, status: 200, json: async () => ({ machines: [] }) });
  /** POST の答え。 */
  posted: () => Promise<Partial<Response>> = async () => ({ ok: true, status: 204 });
  /** 届いた POST の、経路と本文。 */
  readonly posts: (readonly [path: string, body: unknown])[] = [];
  /** アプリとして開いていて、ブラウザの帯がない。 */
  standalone = false;
  /** ページが移った先。 */
  readonly visits: string[] = [];
  /** 同じブラウザで開いているタブ。 */
  readonly tabs: { onmessage: ((event: { data: unknown }) => void) | null }[] = [];

  constructor() {
    const hub = this;
    const origin = "https://hub.example.com";
    vi.stubGlobal("location", { origin, href: `${origin}/`, replace: (path: string) => hub.visits.push(path) });
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(display-mode: standalone)" && hub.standalone }));
    vi.stubGlobal(
      "BroadcastChannel",
      class {
        onmessage = null;
        constructor() {
          hub.tabs.push(this);
        }
        /** 送ったタブ自身には届かない。 */
        postMessage(data: unknown): void {
          for (const tab of hub.tabs) if (tab !== this) queueMicrotask(() => tab.onmessage?.({ data }));
        }
      },
    );
    vi.stubGlobal("fetch", (path: string, { method, body }: RequestInit) => {
      if (method !== "POST") return hub.machines();
      hub.posts.push([path, typeof body === "string" ? JSON.parse(body) : null]);
      return hub.posted();
    });
    vi.stubGlobal(
      "WebSocket",
      class extends FakeSocket {
        constructor(url: URL) {
          super(url, hub);
          hub.sockets.push(this);
        }
      },
    );
  }

  /** 最後に作られた WebSocket。 */
  get latest(): FakeSocket {
    const socket = this.sockets.at(-1);
    if (!socket) throw new Error("No WebSocket was created");
    return socket;
  }
}

/** 待っている Promise と、0 ミリ秒のタイマー（xterm の書き込み）を進める。 */
export const settle = () => vi.advanceTimersByTimeAsync(0);
