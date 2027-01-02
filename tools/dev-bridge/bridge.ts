// Hub の代わりに、手元で画面を動かすサーバー。開発だけに使い、公開する成果物には入らない。
// Access・登録・SSH がないので、外からは使えないように 127.0.0.1 で待ち受け、Host と Origin を確かめる。
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type RequestListener, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join } from "node:path";
import { createServer as createVite } from "vite";
import { type WebSocket, WebSocketServer } from "ws";
import type { Connect } from "./machines.ts";

export type Bridge = {
  readonly url: string;
  /** つながっている WebSocket を、閉じる合図なしに切る。画面にはコード 1006 で見える。 */
  dropAll(): void;
  close(): Promise<void>;
};

/** 画面のファイルの出し方。 */
type Page = { readonly serve: RequestListener; close(): Promise<void> };

const ROOT = join(import.meta.dirname, "../..");
const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json",
};

/** src/web を、直すとすぐに変わるように出す。 */
export async function sourcePage(server: Server): Promise<Page> {
  const vite = await createVite({
    configFile: join(ROOT, "vite.config.ts"),
    root: join(ROOT, "src/web"),
    server: { middlewareMode: true, hmr: { server } },
    logLevel: "warn",
  });
  return { serve: vite.middlewares, close: () => vite.close() };
}

/** `vite build` が `directory` に作った、公開するものと同じファイルを、公開するときと同じヘッダーを付けて出す。 */
export async function builtPage(directory = "dist/web"): Promise<Page> {
  const rules = await readFile(join(ROOT, directory, "_headers"), "utf8");
  const headers = [...rules.matchAll(/^ +([\w-]+): (.+)$/gm)].map(([, name = "", value = ""]) => [name, value] as const);
  return {
    async serve(request, response) {
      // URL が `..` を消すので、directory の外は読めない。
      const path = pathOf(request) === "/" ? "/index.html" : pathOf(request);
      const file = await readFile(join(ROOT, directory, path)).catch(() => null);
      if (!file) return refuse(response, 404);
      for (const [name, value] of headers) response.setHeader(name, value);
      response.setHeader("content-type", CONTENT_TYPES[extname(path)] ?? "application/octet-stream");
      response.end(file);
    },
    async close() {},
  };
}

export async function startBridge(
  port: number,
  machines: Readonly<Record<string, Connect>>,
  openPage: (server: Server) => Promise<Page> = sourcePage,
): Promise<Bridge> {
  const server = createServer((request, response) => {
    if (!isOurHost(request)) return refuse(response, 403);
    const path = pathOf(request);
    if (path === "") return refuse(response, 400);
    if (path === "/api/machines") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ machines: Object.keys(machines) }));
    } else if (path === "/api/browsers") {
      // 手元のつなぎ口には、登録がない。
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ browsers: [] }));
    } else if (path === "/api/feedback") {
      // 手元のつなぎ口からは、メールを送らない。
      response.statusCode = 503;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ reason: "feedbackOff" }));
    } else if (path === "/api/push") {
      // 手元のつなぎ口は、見回りをしない。
      response.statusCode = 503;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ reason: "pushOff" }));
    } else if (path.startsWith("/api/") || path.startsWith("/ws/")) {
      refuse(response, 404);
    } else {
      page.serve(request, response);
    }
  });
  const page = await openPage(server);
  const sockets = new WebSocketServer({ noServer: true, perMessageDeflate: false });

  server.on("upgrade", (request, socket, head) => {
    const path = pathOf(request);
    // ほかの WebSocket は、Vite が画面の差し替えに使う。
    if (path !== "" && !path.startsWith("/ws/")) return;
    const refuseUpgrade = (status: string) => void socket.end(`HTTP/1.1 ${status}\r\n\r\n`);
    const isOurPage = isOurHost(request) && request.headers.origin === `http://${request.headers.host}`;
    if (!isOurPage) return refuseUpgrade("403 Forbidden");
    const name = decode(path.slice("/ws/".length));
    if (!name) return refuseUpgrade("400 Bad Request");
    const connect = Object.hasOwn(machines, name) && machines[name];
    if (!connect) return refuseUpgrade("403 Forbidden");
    sockets.handleUpgrade(request, socket, head, (webSocket) => relay(webSocket, connect));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  const address = server.address() as AddressInfo;
  const hosts = [`127.0.0.1:${address.port}`, `localhost:${address.port}`];

  function isOurHost(request: IncomingMessage): boolean {
    return hosts.includes(request.headers.host ?? "");
  }

  return {
    url: `http://${hosts[0]}/`,
    dropAll() {
      for (const client of sockets.clients) client.terminate();
    },
    async close() {
      for (const client of sockets.clients) client.terminate();
      await page.close();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function relay(webSocket: WebSocket, connect: Connect): void {
  const link = connect(
    (bytes) => webSocket.send(bytes),
    (code) => webSocket.close(code),
  );
  webSocket.binaryType = "nodebuffer";
  webSocket.on("message", (data) => link.write(data as Buffer));
  webSocket.on("close", () => link.end());
  webSocket.on("error", () => webSocket.terminate());
}

/** 読めれば必ず / で始まる。`//` のように読めないものは空。 */
function pathOf(request: IncomingMessage): string {
  return URL.parse(request.url ?? "/", "http://localhost")?.pathname ?? "";
}

/** `%` のあとが読めなければ空。 */
function decode(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return "";
  }
}

function refuse(response: ServerResponse, status: number): void {
  response.statusCode = status;
  response.end();
}
