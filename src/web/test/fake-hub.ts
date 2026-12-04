// Hub と、その先の herdr-core の代わり。ブラウザの WebSocket と fetch の形をしていて、届いたフレームを読んで答える。
import { vi } from "vitest";
import { encodeFrame, type Frame, FrameDecoder, type Terminal } from "../../protocol/index.ts";

const encode = (text: string) => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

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

/** つながった先の core の様子。 */
type FakeCore = Pick<FakeHub, "terminals" | "silent" | "refuseHello">;

export class FakeSocket extends EventTarget {
  static readonly OPEN = 1;
  readonly machine: string;
  readonly #hub: FakeCore;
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
  #nextChannel = 2;
  #seq = 1;

  constructor(url: URL | string, hub: FakeCore) {
    super();
    this.machine = new URL(url).pathname.replace("/ws/", "");
    this.#hub = hub;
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
      const features = ["automatic_input"];
      const result = { generation: 1, version: "0", core: { id: "c", name: "box" }, framed: true, features };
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

  heartbeat(): void {
    this.data(1, `${JSON.stringify({ jsonrpc: "2.0", method: "heartbeat", params: { seq: this.#seq } })}\n`);
  }

  #answer(request: { id: number; method: string; params: Record<string, unknown> }): void {
    this.calls.push(request.method);
    const reply = (body: object) =>
      this.#frame({ channel: 0, kind: "data", data: encode(JSON.stringify({ jsonrpc: "2.0", id: request.id, ...body })) });
    if (request.method === "server.status") reply({ result: {} });
    if (request.method === "events.subscribe") {
      reply({ result: { channel: 1, seq: this.#seq, terminals: this.#hub.terminals } });
    }
    if (request.method === "terminal.attach") {
      const { terminal: address, cols, rows, resumed } = request.params as Attach;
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
  /** `GET /api/machines` の答え。 */
  machines: () => Promise<Partial<Response>> = async () => ({ ok: true, status: 200, json: async () => ({ machines: [] }) });
  /** POST の答え。 */
  posted: () => Promise<Partial<Response>> = async () => ({ ok: true, status: 204 });
  /** 届いた POST の、経路と本文。 */
  readonly posts: (readonly [path: string, body: unknown])[] = [];
  /** ページが移った先。 */
  readonly visits: string[] = [];
  /** 同じブラウザで開いているタブ。 */
  readonly tabs: { onmessage: ((event: { data: unknown }) => void) | null }[] = [];

  constructor() {
    const hub = this;
    vi.stubGlobal("location", { href: "https://hub.example.com/", replace: (path: string) => hub.visits.push(path) });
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
    if (!socket) throw new Error("WebSocket が作られていない");
    return socket;
  }
}

/** 待っている Promise と、0 ミリ秒のタイマー（xterm の書き込み）を進める。 */
export const settle = () => vi.advanceTimersByTimeAsync(0);
