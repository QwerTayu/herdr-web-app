// 本番の入口のまま、プッシュサービスへの送信だけを、手元の受け口（`COLLECTOR`）に回す。本来の宛先はヘッダーに書く。
import { env } from "cloudflare:workers";

const send = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const headers = new Headers(init?.headers);
  headers.set("X-Endpoint", String(input));
  return send((env as unknown as { COLLECTOR: string }).COLLECTOR, { ...init, headers } as RequestInit);
};

export { default, Gate, Relay, Watcher } from "../index.ts";
