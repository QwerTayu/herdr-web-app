// 手元で動かすときだけの入口。`npm run dev` が使い、本番の設定（wrangler.jsonc の main）からは読まない。
import { type Admit, createHub } from "./hub.ts";
import { Relay as ProductionRelay } from "./relay.ts";

const LOOPBACK = new Set(["localhost", "127.0.0.1"]);

/**
 * この Mac で開いたページだけを通す。
 * ホスト名も見るのは、別の名前を 127.0.0.1 に向けたページと、間違えて公開したときを断るため。
 */
const admitLocal: Admit = async (request) => {
  const { hostname, origin } = new URL(request.url);
  const from = request.headers.get("Origin");
  // ブラウザは、WebSocket には必ず Origin を付け、同じ origin への GET には付けない。
  const isOurPage = from === origin || (from === null && request.headers.get("Upgrade") === null);
  if (LOOPBACK.has(hostname) && isOurPage) return { kind: "admitted", registration: "local" };
  return { kind: "refused", response: new Response("Forbidden", { status: 403 }) };
};

/** 手元の入口には登録がないので、つながっている間も確かめない。 */
export class Relay extends ProductionRelay {
  protected override async isStillRegistered(): Promise<boolean> {
    return true;
  }
}

// 設定にある Durable Object なので、出さないと動かない。手元の入口は使わない。
export { Gate } from "./gate.ts";
export default createHub(admitLocal);
