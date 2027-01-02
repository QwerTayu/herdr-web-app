// 手元で動かすときだけの入口。`npm run dev` が使い、本番の設定（wrangler.jsonc の main）からは読まない。
import { type Admit, createHub } from "./hub.ts";
import { Relay as ProductionRelay } from "./relay.ts";

const LOOPBACK_NAMES = new Set(["localhost", "127.0.0.1"]);
const LOOPBACK_ADDRESSES = new Set(["127.0.0.1", "::1"]);

/**
 * 手元のマシンのブラウザで、この入口から開いたページだけを通す。
 *
 * `request.url` と Host だけでは決められない。手元で Worker を動かす miniflare は、頼む側が MF-Original-URL を
 * 付けると、どちらもそのとおりに書き換える。ページを見分けるのは、ページの JavaScript から変えられない
 * Origin と Sec-Fetch-Site で、127.0.0.1 に向けた別の名前の http のページには、ブラウザが Sec-Fetch-Site を付けない。
 *
 * ブラウザでないものは、どのヘッダーも好きに付けられる。CF-Connecting-IP も、なければ miniflare が相手のアドレスを
 * 入れるだけなので、外から届いたときに断れるのは、これを偽らない相手まで。外に出さない守りは、127.0.0.1 だけで待つこと。
 */
const admitLocal: Admit = async (request) => {
  if (isOurPage(request)) return { kind: "admitted", registration: "local", signedInUntil: Infinity };
  return { kind: "refused", response: new Response("Forbidden", { status: 403 }) };
};

function isOurPage({ url, headers }: Request): boolean {
  const { hostname, origin } = new URL(url);
  if (!LOOPBACK_NAMES.has(hostname)) return false;
  if (!LOOPBACK_ADDRESSES.has(headers.get("CF-Connecting-IP") ?? "")) return false;
  const from = headers.get("Origin");
  if (from !== null) return from === origin;
  // ブラウザは、WebSocket には必ず Origin を付け、同じ origin への GET には付けない。
  return headers.get("Upgrade") === null && headers.get("Sec-Fetch-Site") === "same-origin";
}

/** 手元の入口には登録がないので、つながっている間も確かめない。 */
export class Relay extends ProductionRelay {
  protected override async isStillRegistered(): Promise<boolean> {
    return true;
  }
}

// 設定にある Durable Object なので、出さないと動かない。手元の入口は使わない。
export { Gate } from "./gate.ts";
export { Watcher } from "./watcher.ts";
export default createHub(admitLocal);
