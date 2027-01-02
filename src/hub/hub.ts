import { ConfigError, type HubConfig, type Machine, readConfig } from "./config.ts";
import type { Gate } from "./gate.ts";
import { refuse, refuseMisconfigured } from "./refusal.ts";
import type { Relay } from "./relay.ts";
import type { Watcher } from "./watcher.ts";

export interface Env {
  /** wrangler.jsonc の vars。 */
  readonly MACHINES?: unknown;
  readonly ACCESS_TEAM_DOMAIN?: unknown;
  readonly ACCESS_AUD?: unknown;
  /** Worker の secret。 */
  readonly SSH_KEY?: unknown;
  readonly TOTP_SECRET?: unknown;
  /** プッシュ通知の署名に使う。なければ、通知を使わない。 */
  readonly VAPID_PRIVATE_KEY?: unknown;
  /** プッシュ通知のために、毎分マシンを見回る。 */
  readonly WATCHER?: DurableObjectNamespace<Watcher>;
  /** Workers VPC。マシンの sshd に届く。 */
  readonly MESH?: Fetcher;
  readonly RELAY: DurableObjectNamespace<Relay>;
  readonly GATE: DurableObjectNamespace<Gate>;
  /** フィードバックを送る send_email のバインディングと、差出人・宛先。なければ使わない。 */
  readonly FEEDBACK_MAIL?: SendEmail;
  readonly FEEDBACK_FROM?: unknown;
  readonly FEEDBACK_TO?: unknown;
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

/** WebSocket のほかの、すべての答えに付けるヘッダー。画面のファイルに付けるものは、src/web/public/_headers にある。 */
const HEADERS = {
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
  "Referrer-Policy": "no-referrer",
  "Strict-Transport-Security": "max-age=31536000",
  "X-Content-Type-Options": "nosniff",
};

/**
 * `/api` と `/ws` の入口。`admit` が通さないリクエストには、設定もマシンも触らせない。
 * `routes` は門番が自分で答える POST の経路で、`admit` を通らない。
 */
export function createHub(admit: Admit, routes: ReadonlyMap<string, Route> = new Map()): ExportedHandler<Env> {
  const answer: Route = async (request, env) => {
    const { pathname } = new URL(request.url);
    if (!/^\/(api|ws)(\/|$)/.test(pathname)) return new Response("Not Found", { status: 404 });
    const route = routes.get(pathname);
    if (route) return request.method === "POST" ? route(request, env) : refuseMethod("POST");
    const admission = await admit(request, env);
    if (admission.kind !== "admitted") return admission.response;
    if (request.method !== "GET") return refuseMethod("GET");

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
      for (const [name, value] of Object.entries(HEADERS)) fresh.headers.set(name, value);
      return fresh;
    },
  };
}

function refuseMethod(allowed: string): Response {
  return new Response("Method Not Allowed", { status: 405, headers: { Allow: allowed } });
}

/** 途中で失敗したリクエストは、通さない。 */
function explainFailure(error: unknown): Response {
  console.error(`Couldn't answer the request: ${error}`);
  return error instanceof ConfigError ? refuseMisconfigured(error.message) : refuse("unavailable");
}

/** `/ws/<マシン名>` が指すマシン。 */
export function findMachine(request: Request, config: HubConfig): Machine | undefined {
  const name = /^\/ws\/([^/]+)$/.exec(new URL(request.url).pathname)?.[1];
  return name === undefined ? undefined : config.machines.get(name);
}
