import { DisconnectedError, type Transport, type TransportReceiver } from "../protocol/index.ts";

// Hub と画面の間の約束。`GET /api/machines` と `GET /ws/<マシン名>`。

/** Hub が WebSocket を閉じるときの番号。ほかに 1000（向こうが終わった）、1011 と 1006（そのほか）がある。 */
export const CLOSE = { hostKeyMismatch: 4001, loginRefused: 4002, unreachable: 4003 } as const;

export type MachinesReply =
  | { readonly kind: "ok"; readonly machines: readonly string[] }
  /** ログインか、このブラウザの登録が要る。 */
  | { readonly kind: "signInNeeded" };

/** Hub に届かないときと、ほかの答えのときは reject する。 */
export async function fetchMachines(): Promise<MachinesReply> {
  // ログインが切れると、別のドメインのログインの画面へ転送される。追いかけずに、ここで見分ける。
  const response = await fetch("/api/machines", { redirect: "manual", signal: AbortSignal.timeout(10_000) });
  if (response.type === "opaqueredirect" || response.status === 401 || response.status === 403) {
    return { kind: "signInNeeded" };
  }
  if (!response.ok) throw new Error(`/api/machines が ${response.status} を返した`);
  return { kind: "ok", machines: readMachines(await response.json()) };
}

function readMachines(body: unknown): string[] {
  const machines = typeof body === "object" && body !== null && "machines" in body ? body.machines : null;
  if (Array.isArray(machines) && machines.every((name) => typeof name === "string")) return machines;
  throw new Error("/api/machines の答えが読めない");
}

/** Hub を通した、マシン 1 台の `hc connect` への通り道。 */
export class Line implements Transport {
  /** WebSocket が開いたら解決する。開く前に閉じたら reject する。 */
  readonly opened: Promise<void>;
  readonly #socket: WebSocket;
  #receiver: TransportReceiver | null = null;
  #hasOpened = false;
  #closeCode: number | null = null;
  #closeReason = "";
  #lastHeardAt = Date.now();

  constructor(machine: string) {
    const url = new URL(`/ws/${encodeURIComponent(machine)}`, location.href);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    this.#socket = new WebSocket(url);
    this.#socket.binaryType = "arraybuffer";

    const { promise, resolve, reject } = Promise.withResolvers<void>();
    this.opened = promise;
    this.#socket.addEventListener("open", () => {
      this.#hasOpened = true;
      this.#lastHeardAt = Date.now();
      resolve();
    });
    this.#socket.addEventListener("message", (event: MessageEvent<ArrayBuffer>) => {
      this.#lastHeardAt = Date.now();
      this.#receiver?.receive(new Uint8Array(event.data));
    });
    this.#socket.addEventListener("close", ({ code }) => {
      this.#closeCode = code;
      this.#closeReason = `WebSocket が閉じた（${code}）`;
      reject(new DisconnectedError(this.#closeReason));
      this.#receiver?.closed(this.#closeReason);
    });
  }

  get hasOpened(): boolean {
    return this.#hasOpened;
  }

  /** WebSocket が閉じた番号。まだ閉じていなければ null。 */
  get closeCode(): number | null {
    return this.#closeCode;
  }

  /** 最後に何か届いた時刻（1970 年からのミリ秒）。まだ何も届いていなければ、つなぎ始めたか、開いた時刻。 */
  get lastHeardAt(): number {
    return this.#lastHeardAt;
  }

  send(bytes: Uint8Array<ArrayBuffer>): void {
    if (this.#socket.readyState === WebSocket.OPEN) this.#socket.send(bytes);
  }

  close(): void {
    this.#socket.close();
  }

  listen(receiver: TransportReceiver): void {
    this.#receiver = receiver;
    if (this.#closeCode !== null) receiver.closed(this.#closeReason);
  }
}
