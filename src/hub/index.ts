// 本番の入口。画面のファイルは、Worker を呼ぶ前に Cloudflare が返す（wrangler の assets）。
import { admit } from "./admit.ts";
import { createHub } from "./hub.ts";

export { Relay } from "./relay.ts";
export default createHub(admit);
