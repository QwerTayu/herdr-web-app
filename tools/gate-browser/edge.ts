// Cloudflare の入口の代わり。https で待ち、Access にログインしていれば JWT を付けて、本番の Worker に渡す。
import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { type WebSocket, WebSocketServer } from "ws";
import type { FakeAccess } from "../../src/hub/testing/access.ts";
import type { LocalHub } from "../../src/hub/testing/local-hub.ts";

export const HUB = "https://hub.example.com";
export const EVIL = "https://evil.example.com";

/** Access が、このアプリのドメインに置く Cookie。本物には JWT が入る。 */
const SESSION = "CF_Authorization=signed-in";
const SESSION_ATTRIBUTES = "Path=/; Secure; SameSite=None";

/** 中継が自分で付け直すヘッダー。 */
const HOP_BY_HOP = /^(host|connection|upgrade|content-length|transfer-encoding|sec-websocket-.*)$/;

export class Edge {
  /** Access のログインが切れる時刻（1970 年からのミリ秒）。ログインしたどのブラウザにも効く。 */
  signedInUntil = 0;
  /** POST を Worker に渡すが、答えをブラウザに返さずに切る。 */
  losesAnswers = false;
  /** 証明書の鍵の SHA-256。Chrome の `--ignore-certificate-errors-spki-list` に渡すと、本物の証明書として扱われる。 */
  readonly certificateKey: string;
  readonly #access: FakeAccess;
  readonly #hub: LocalHub;
  readonly #sockets = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  readonly #server;

  /** `dir` に、その場で作った証明書を置く。 */
  constructor(dir: string, access: FakeAccess, hub: LocalHub) {
    this.#access = access;
    this.#hub = hub;
    const [key, cert] = [join(dir, "edge.key"), join(dir, "edge.crt")];
    const options = ["-newkey", "rsa:2048", "-nodes", "-subj", "/CN=example.com", "-days", "1", "-keyout", key, "-out", cert];
    execFileSync("openssl", ["req", "-x509", ...options], { stdio: "ignore" });
    const { publicKey } = new X509Certificate(readFileSync(cert));
    this.certificateKey = createHash("sha256").update(publicKey.export({ type: "spki", format: "der" })).digest("base64");
    this.#server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (request, response) => {
      this.#serve(request, response).catch((error) => response.destroy(error));
    });
    this.#server.on("upgrade", (request, socket, head) => {
      this.#upgrade(request, socket, head).catch((error) => socket.destroy(error));
    });
  }

  get signedIn(): boolean {
    return Date.now() < this.signedInUntil;
  }

  /** ログインは 1 時間続く。 */
  set signedIn(signedIn: boolean) {
    this.signedInUntil = signedIn ? Date.now() + 3_600_000 : 0;
  }

  async listen(): Promise<number> {
    await new Promise<void>((resolve) => this.#server.listen(0, "127.0.0.1", resolve));
    return (this.#server.address() as AddressInfo).port;
  }

  stop(): void {
    for (const client of this.#sockets.clients) client.terminate();
    this.#server.closeAllConnections();
    this.#server.close();
  }

  async #serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", `https://${request.headers.host}`);
    if (url.origin === EVIL) {
      response.setHeader("content-type", "text/html");
      return void response.end(`<iframe src="${HUB}/"></iframe>`);
    }
    if (url.pathname === "/cdn-cgi/access/logout") return this.#signOut(url, response);
    if (url.hostname === this.#access.teamDomain) {
      if (url.pathname === "/enter") {
        this.signedIn = true;
        return void response.writeHead(302, { location: `${HUB}/cdn-cgi/access/authorized` }).end();
      }
      response.setHeader("content-type", "text/html");
      return void response.end('<h1>Access</h1><a id="enter" href="/enter">enter</a>');
    }
    if (url.pathname === "/cdn-cgi/access/authorized") {
      return void response.writeHead(302, { location: "/", "set-cookie": `${SESSION}; ${SESSION_ATTRIBUTES}` }).end();
    }
    if (!this.#admits(request)) return void response.writeHead(302, { location: this.#loginPage }).end();

    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const answer = await this.#hub.hub.fetch(url, {
      method: request.method ?? "GET",
      headers: await this.#headers(request),
      redirect: "manual",
      ...(chunks.length === 0 ? {} : { body: Buffer.concat(chunks) }),
    });
    if (this.losesAnswers && request.method === "POST") return void response.destroy();
    const headers = [...answer.headers].filter(([name]) => !/^(content-encoding|content-length|transfer-encoding)$/.test(name));
    response.writeHead(answer.status, headers.flat());
    response.end(Buffer.from(await answer.arrayBuffer()));
  }

  /**
   * どのブラウザのログインも無効にして、開いたドメインの Cookie を消す。`returnTo` があれば、そこに移す。
   * 移せるのは、この team と、そのアプリのドメインだけ。`https://` は省ける。
   * https://developers.cloudflare.com/cloudflare-one/access-controls/access-settings/session-management/#log-out-as-a-user
   */
  #signOut(url: URL, response: ServerResponse): void {
    const returnTo = url.searchParams.get("returnTo");
    const target = returnTo === null ? null : URL.parse(/^https?:/.test(returnTo) ? returnTo : `https://${returnTo}`);
    if (returnTo !== null && target?.origin !== HUB && target?.hostname !== this.#access.teamDomain) {
      return void response.writeHead(400).end("Invalid redirect URL");
    }
    this.signedIn = false;
    response.setHeader("set-cookie", `CF_Authorization=; Max-Age=0; ${SESSION_ATTRIBUTES}`);
    if (target) return void response.writeHead(302, { location: target.href }).end();
    response.setHeader("content-type", "text/html");
    response.end("<h1>logged out</h1>");
  }

  #admits({ headers }: IncomingMessage): boolean {
    return this.signedIn && (headers.cookie ?? "").split("; ").includes(SESSION);
  }

  async #upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    if (!this.#admits(request)) return void socket.end(`HTTP/1.1 302 Found\r\nLocation: ${this.#loginPage}\r\n\r\n`);
    const headers = { ...(await this.#headers(request)), Upgrade: "websocket" };
    const answer = await this.#hub.hub.fetch(new URL(request.url ?? "/", HUB), { headers });
    const remote = answer.webSocket;
    if (!remote) return void socket.end(`HTTP/1.1 ${answer.status} Refused\r\n\r\n`);
    this.#sockets.handleUpgrade(request, socket, head, (local: WebSocket) => {
      local.on("message", (data) => remote.send(data as Buffer<ArrayBuffer>));
      local.on("close", () => remote.close());
      remote.addEventListener("message", ({ data }) => local.send(data));
      remote.addEventListener("close", ({ code }) => local.close(code === 1005 || code === 1006 ? 1011 : code));
      remote.accept();
    });
  }

  get #loginPage(): string {
    return `https://${this.#access.teamDomain}/`;
  }

  async #headers(request: IncomingMessage): Promise<Record<string, string>> {
    const given = Object.entries(request.headers).filter(([name]) => !HOP_BY_HOP.test(name) && !name.startsWith(":"));
    const headers = Object.fromEntries(given.map(([name, value]) => [name, String(value)]));
    const exp = Math.floor(this.signedInUntil / 1000);
    return { ...headers, "cf-access-jwt-assertion": await this.#access.token({ claims: { exp } }) };
  }
}
