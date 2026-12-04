import { ConfigError, type HubConfig, type Machine, readConfig } from "./config.ts";
import type { Relay } from "./relay.ts";

export interface Env {
  /** wrangler.jsonc の vars。 */
  readonly MACHINES?: unknown;
  /** Worker の secret。 */
  readonly SSH_KEY?: unknown;
  /** Workers VPC。マシンの sshd に届く。 */
  readonly MESH: Fetcher;
  readonly RELAY: DurableObjectNamespace<Relay>;
}

/** リクエストを通してよければ true を返す。 */
export type Admit = (request: Request, env: Env) => Promise<boolean>;

/** `/api` と `/ws` の入口。`admit` が通さないリクエストには、設定もマシンも触らせない。 */
export function createHub(admit: Admit): ExportedHandler<Env> {
  return {
    async fetch(request, env) {
      const { pathname } = new URL(request.url);
      if (!/^\/(api|ws)(\/|$)/.test(pathname)) return new Response("Not Found", { status: 404 });
      if (!(await admit(request, env))) return new Response("Forbidden", { status: 403 });

      return withConfig(env, async (config) => {
        if (pathname === "/api/machines") return Response.json({ machines: [...config.machines.keys()] });
        if (!findMachine(request, config)) return new Response("Not Found", { status: 404 });
        if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
          return new Response("Upgrade Required", { status: 426, headers: { Upgrade: "websocket" } });
        }
        return env.RELAY.get(env.RELAY.newUniqueId()).fetch(request);
      });
    },
  };
}

/** `/ws/<マシン名>` が指すマシン。 */
export function findMachine(request: Request, config: HubConfig): Machine | undefined {
  const name = /^\/ws\/([^/]+)$/.exec(new URL(request.url).pathname)?.[1];
  return name === undefined ? undefined : config.machines.get(name);
}

/** 設定が間違っていれば、`respond` の代わりに、どこが間違いかを返す。 */
export async function withConfig(env: Env, respond: (config: HubConfig) => Promise<Response>): Promise<Response> {
  try {
    return await respond(readConfig(env));
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    console.error(error.message);
    return new Response(`Hub の設定が間違っている: ${error.message}`, { status: 500 });
  }
}
