import { DisconnectedError, type Transport, type TransportReceiver } from "../protocol/index.ts";
import { thisBrowser } from "./browser-label.ts";

// Hub と画面の間の約束。`GET /api/machines`、`GET /ws/<マシン名>`、`POST /api/register`、`POST /api/unregister`、
// `POST /api/unregister-all`、`POST /api/browsers`、`POST /api/unregister-browser`、`POST /api/feedback`。

/** Hub が WebSocket を閉じるときの番号。ほかに 1000（向こうが終わった）、1011 と 1006（そのほか）がある。 */
export const CLOSE = { hostKeyMismatch: 4001, loginRefused: 4002, unreachable: 4003, misconfigured: 4004 } as const;

/** Access にログインする必要がある。ページを開き直すと、ログインの画面が出る。 */
type SignInNeeded = { readonly kind: "signInNeeded" };
/** Hub の設定が間違っている。`problem` は、直すところ。 */
type Misconfigured = { readonly kind: "misconfigured"; readonly problem: string };

/** Hub に入れてもらえないわけ。どれも、人が何かするまで変わらない。 */
export type Barred =
  | SignInNeeded
  | Misconfigured
  /** ログインはできているが、このブラウザの登録が要る。 */
  | { readonly kind: "registrationNeeded" };

export type MachinesReply = { readonly kind: "ok"; readonly machines: readonly string[] } | Barred;

export type RegisterReply =
  | { readonly kind: "ok" }
  | SignInNeeded
  | Misconfigured
  /** 番号が違うか、もう使われている。 */
  | { readonly kind: "wrongCode" }
  /** 間違いが続いたので、この秒数の間は、正しい番号も断られる。 */
  | { readonly kind: "locked"; readonly seconds: number };

/** 登録を外すブラウザ。`all` は、このブラウザも含む。 */
export type Browsers = "this" | "all";

export type UnregisterReply = { readonly kind: "ok" } | Barred;

/** 登録したブラウザの一覧の 1 行。時刻は 1970 年からのミリ秒。 */
export interface RegisteredBrowser {
  readonly id: string;
  /** v1.2.0 より前に登録したものは null。 */
  readonly browser: string | null;
  readonly registeredAt: number;
  readonly usedAt: number | null;
  readonly expiresAt: number;
  /** このブラウザのもの。 */
  readonly current: boolean;
}

export type BrowsersReply = { readonly kind: "ok"; readonly browsers: readonly RegisteredBrowser[] } | Barred;

// 次の関数は、Hub に届かないときと、ほかの答えのときは reject する。

export async function fetchMachines(): Promise<MachinesReply> {
  const response = await ask("/api/machines");
  if (response.ok) return { kind: "ok", machines: readMachines(await response.json()) };
  if (needsSignIn(response)) return { kind: "signInNeeded" };
  const { reason, problem } = await readRefusal(response);
  if (reason === "register") return { kind: "registrationNeeded" };
  if (reason === "misconfigured") return { kind: "misconfigured", problem: String(problem) };
  if (response.status === 403) return { kind: "signInNeeded" };
  throw new Error(`/api/machines returned ${response.status}`);
}

export async function registerBrowser(code: string): Promise<RegisterReply> {
  const body = JSON.stringify({ code, browser: thisBrowser() });
  const response = await ask("/api/register", { method: "POST", body });
  if (response.ok) return { kind: "ok" };
  if (needsSignIn(response)) return { kind: "signInNeeded" };
  const { reason, problem, retryAfterSeconds } = await readRefusal(response);
  if (reason === "misconfigured") return { kind: "misconfigured", problem: String(problem) };
  if (reason === "wrongCode") return { kind: "wrongCode" };
  if (reason === "locked" && typeof retryAfterSeconds === "number") return { kind: "locked", seconds: retryAfterSeconds };
  throw new Error(`/api/register returned ${response.status}`);
}

export async function unregisterBrowsers(browsers: Browsers): Promise<UnregisterReply> {
  const path = browsers === "all" ? "/api/unregister-all" : "/api/unregister";
  const response = await ask(path, { method: "POST" });
  if (response.ok) return { kind: "ok" };
  return barredBy(path, response);
}

export async function fetchBrowsers(): Promise<BrowsersReply> {
  const response = await ask("/api/browsers", { method: "POST" });
  if (response.ok) return { kind: "ok", browsers: readBrowsers(await response.json()) };
  return barredBy("/api/browsers", response);
}

/** ほかのブラウザの登録を 1 つ外す。このブラウザのものは、`unregisterBrowsers("this")` で外す。 */
export async function unregisterBrowser(id: string): Promise<UnregisterReply> {
  const path = "/api/unregister-browser";
  const response = await ask(path, { method: "POST", body: JSON.stringify({ id }) });
  if (response.ok) return { kind: "ok" };
  return barredBy(path, response);
}

export type FeedbackReply =
  | { readonly kind: "ok" }
  | Barred
  /** Hub が、送った形を読めなかった。 */
  | { readonly kind: "badRequest" }
  /** 1 時間に送れる数を越えた。 */
  | { readonly kind: "tooMany" }
  /** この Hub には、送る設定がない。 */
  | { readonly kind: "off" }
  /** Hub がメールを送れなかった。 */
  | { readonly kind: "sendFailed" };

/** Settings の Feedback に書いた文と画像を送る。 */
export async function sendFeedback(form: FormData): Promise<FeedbackReply> {
  const path = "/api/feedback";
  // 画像を添えると大きいので、ほかより長く待つ。
  const response = await fetch(path, { method: "POST", body: form, redirect: "manual", signal: AbortSignal.timeout(60_000) });
  if (response.ok) return { kind: "ok" };
  if (response.status === 400) return { kind: "badRequest" };
  if (response.status === 429) return { kind: "tooMany" };
  if (response.status === 503 || response.status === 502) {
    const { reason } = await readRefusal(response.clone());
    if (reason === "feedbackOff") return { kind: "off" };
    if (reason === "sendFailed") return { kind: "sendFailed" };
  }
  return barredBy(path, response);
}

/** 登録したブラウザだけが使える経路の、断った答え。 */
export async function barredBy(path: string, response: Response): Promise<Barred> {
  if (needsSignIn(response)) return { kind: "signInNeeded" };
  const { reason, problem } = await readRefusal(response);
  if (reason === "register") return { kind: "registrationNeeded" };
  if (reason === "misconfigured") return { kind: "misconfigured", problem: String(problem) };
  throw new Error(`${path} returned ${response.status}`);
}

function readBrowsers(body: unknown): RegisteredBrowser[] {
  const browsers = typeof body === "object" && body !== null && "browsers" in body ? body.browsers : null;
  if (Array.isArray(browsers) && browsers.every(isRegisteredBrowser)) return browsers;
  throw new Error("Can't read the answer of /api/browsers");
}

function isRegisteredBrowser(row: unknown): row is RegisteredBrowser {
  if (typeof row !== "object" || row === null) return false;
  const { id, browser, registeredAt, usedAt, expiresAt, current } = row as Record<string, unknown>;
  return (
    typeof id === "string" &&
    (browser === null || typeof browser === "string") &&
    typeof registeredAt === "number" &&
    (usedAt === null || typeof usedAt === "number") &&
    typeof expiresAt === "number" &&
    typeof current === "boolean"
  );
}

/**
 * Access からログアウトする。Cloudflare が、Hub の手前で答える。
 * アプリとして開いていると、そのあとの画面から戻る方法がないので、このアプリに戻してもらう。ログインの画面に着く。
 * タブでは戻さない。Access の設定によっては、残っている Google などのログインで、すぐにまたログインしてしまう。
 */
export function signOut(): void {
  const asApp = matchMedia("(display-mode: standalone)").matches;
  location.replace(`/cdn-cgi/access/logout${asApp ? `?returnTo=${encodeURIComponent(location.origin)}` : ""}`);
}

/** ログインが切れると、別のドメインのログインの画面へ転送される。追いかけずに、`needsSignIn` で見分ける。 */
function ask(path: string, options: RequestInit = {}): Promise<Response> {
  return fetch(path, { ...options, redirect: "manual", signal: AbortSignal.timeout(10_000) });
}

function needsSignIn({ type, status }: Response): boolean {
  return type === "opaqueredirect" || status === 401;
}

/** 断った答えの本文。読めなければ、わけはわからないままにする。 */
export async function readRefusal(
  response: Response,
): Promise<{ readonly reason?: unknown; readonly problem?: unknown; readonly retryAfterSeconds?: unknown }> {
  try {
    const body: unknown = await response.json();
    return typeof body === "object" && body !== null ? body : {};
  } catch {
    return {};
  }
}

function readMachines(body: unknown): string[] {
  const machines = typeof body === "object" && body !== null && "machines" in body ? body.machines : null;
  if (Array.isArray(machines) && machines.every((name) => typeof name === "string")) return machines;
  throw new Error("Can't read the answer of /api/machines");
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
      this.#closeReason = `WebSocket closed (${code})`;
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
