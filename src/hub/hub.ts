import { ConfigError, type HubConfig, type Machine, readConfig } from "./config.ts";
import type { Gate } from "./gate.ts";
import { refuse } from "./refusal.ts";
import type { Relay } from "./relay.ts";

export interface Env {
  /** wrangler.jsonc の vars。 */
  readonly MACHINES?: unknown;
  readonly ACCESS_TEAM_DOMAIN?: unknown;
  readonly ACCESS_AUD?: unknown;
  /** Worker の secret。 */
  readonly SSH_KEY?: unknown;
  readonly TOTP_SECRET?: unknown;
  /** Workers VPC。マシンの sshd に届く。 */
  readonly MESH?: Fetcher;
  readonly RELAY: DurableObjectNamespace<Relay>;
  readonly GATE: DurableObjectNamespace<Gate>;
}

/** 門番の答え。通さなければ、`response` をブラウザに返す。 */
export type Admission =
  /** つながっている間も、`registration` があり、`signedInUntil`（1970 年からのミリ秒）を過ぎていないかを確かめる。 */
  | { readonly kind: "admitted"; readonly registration: string; readonly signedInUntil: number }
  | { readonly kind: "refused"; readonly response: Response };

export type Admit = (request: Request, env: Env) => Promise<Admission>;
export type Route = (request: Request, env: Env) => Promise<Response>;

/** `Relay` に渡すリクエストで、どの登録で入り、いつまでログインしているかを伝えるヘッダー。 */
export const REGISTRATION_HEADER = "X-Registration";
export const SIGNED_IN_UNTIL_HEADER = "X-Signed-In-Until";

/**
 * `/api` と `/ws` の入口。`admit` が通さないリクエストには、設定もマシンも触らせない。
 * `routes` は門番が自分で答える POST の経路で、`admit` を通らない。
 */
export function createHub(admit: Admit, routes: ReadonlyMap<string, Route> = new Map()): ExportedHandler<Env> {
  const answer: Route = async (request, env) => {
    const { pathname } = new URL(request.url);
    if (!/^\/(api|ws)(\/|$)/.test(pathname)) return new Response("Not Found", { status: 404 });
    const route = routes.get(pathname);
    if (route) {
      if (request.method === "POST") return route(request, env);
      return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });
    }
    const admission = await admit(request, env);
    if (admission.kind !== "admitted") return admission.response;

    const config = readConfig(env);
    if (pathname === "/api/machines") return Response.json({ machines: [...config.machines.keys()] });
    if (!findMachine(request, config)) return new Response("Not Found", { status: 404 });
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Upgrade Required", { status: 426, headers: { Upgrade: "websocket" } });
    }
    const forwarded = new Request(request);
    // 門番だけが読むもの。Relay には要らない。
    for (const name of ["Cookie", "Cf-Access-Jwt-Assertion"]) forwarded.headers.delete(name);
    forwarded.headers.set(REGISTRATION_HEADER, admission.registration);
    forwarded.headers.set(SIGNED_IN_UNTIL_HEADER, String(admission.signedInUntil));
    return env.RELAY.get(env.RELAY.newUniqueId()).fetch(forwarded);
  };

  return {
    async fetch(request, env) {
      const response = await answer(request, env).catch(explainFailure);
      if (response.webSocket) return response;
      const fresh = new Response(response.body, response);
      fresh.headers.set("Cache-Control", "no-store");
      return fresh;
    },
  };
}

/** 途中で失敗したリクエストは、通さない。 */
function explainFailure(error: unknown): Response {
  if (error instanceof ConfigError) return explainConfig(error);
  console.error(`リクエストに答えられない: ${error}`);
  return refuse("unavailable");
}

function explainConfig(error: ConfigError): Response {
  console.error(error.message);
  return new Response(`Hub の設定が間違っている: ${error.message}`, { status: 500 });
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
    return explainConfig(error);
  }
}
