// 本番の入口。画面のファイルは、Worker を呼ぶ前に Cloudflare が返す（wrangler の assets）。
import { admit, registrationRoutes } from "./admit.ts";
import { createHub, type Env } from "./hub.ts";

export { Gate } from "./gate.ts";
export { Relay } from "./relay.ts";
export { Watcher } from "./watcher.ts";
export default {
  ...createHub(admit, registrationRoutes),
  async scheduled(_event, env) {
    if (env.VAPID_PRIVATE_KEY) await env.WATCHER?.getByName("watcher").poll();
  },
} satisfies ExportedHandler<Env>;
