// 手元で動かすときだけの入口。`npm run dev` が使い、本番の設定（wrangler.jsonc の main）からは読まない。
import { type Admit, createHub } from "./hub.ts";

const LOOPBACK = new Set(["localhost", "127.0.0.1"]);

/**
 * この Mac で開いたページだけを通す。
 * ホスト名も見るのは、別の名前を 127.0.0.1 に向けたページと、間違えて公開したときを断るため。
 */
const admitLocal: Admit = async (request) => {
  const { hostname, origin } = new URL(request.url);
  if (!LOOPBACK.has(hostname)) return false;
  const from = request.headers.get("Origin");
  // ブラウザは、WebSocket には必ず Origin を付け、同じ origin への GET には付けない。
  return from === origin || (from === null && request.headers.get("Upgrade") === null);
};

export { Relay } from "./relay.ts";
export default createHub(admitLocal);
