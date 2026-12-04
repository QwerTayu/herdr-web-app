import { readSignIn, type SignIn } from "./access.ts";
import { readGateConfig } from "./config.ts";
import { cookieFor, EXPIRED_COOKIE, hashOf, newToken, readTokenHash } from "./cookie.ts";
import { gateOf } from "./gate.ts";
import type { Admit, Env, Route } from "./hub.ts";
import { refuse, refuseWhileLocked } from "./refusal.ts";

/** 本番の門番。Origin と Access の JWT と、登録済みの Cookie を確かめる。 */
export const admit: Admit = async (request, env) => {
  const visitor = await identify(request, env);
  if (visitor.kind !== "signedIn") return visitor;
  const registration = readTokenHash(request);
  if (registration === null || (await gateOf(env).ownerOf(registration)) !== visitor.subject) {
    return { kind: "refused", response: refuse("register") };
  }
  return { kind: "admitted", registration, signedInUntil: visitor.until };
};

/** 1Password の番号を確かめて、このブラウザを登録する。 */
const register: Route = async (request, env) => {
  const visitor = await identify(request, env);
  if (visitor.kind !== "signedIn") return visitor.response;
  const code = await readCode(request);
  if (code === null) return refuse("badRequest");

  const token = newToken();
  const result = await gateOf(env).register({
    code,
    subject: visitor.subject,
    tokenHash: hashOf(token),
    replaces: readTokenHash(request),
  });
  switch (result.kind) {
    case "accepted":
      return new Response(null, { status: 204, headers: { "Set-Cookie": cookieFor(token) } });
    case "wrongCode":
      return refuse("wrongCode");
    case "locked":
      return refuseWhileLocked(result.seconds);
  }
};

/** このブラウザの登録を外す。ほかの人の登録でも、Cookie は消す。つながっている接続は、Relay が気づいて切る。 */
const unregister: Route = async (request, env) => {
  const visitor = await identify(request, env);
  if (visitor.kind !== "signedIn") return visitor.response;
  const registration = readTokenHash(request);
  if (registration !== null) await gateOf(env).unregister(registration, visitor.subject);
  return new Response(null, { status: 204, headers: { "Set-Cookie": EXPIRED_COOKIE } });
};

/**
 * ログインしている人のすべてのブラウザの登録を、一度に外す。つながっている接続は、Relay が気づいて切る。
 * 共用の PC に残った Access のログインだけで、ほかのブラウザを締め出せないように、登録したブラウザからだけ受ける。
 */
const unregisterAll: Route = async (request, env) => {
  const visitor = await identify(request, env);
  if (visitor.kind !== "signedIn") return visitor.response;
  const registration = readTokenHash(request);
  if (registration === null || !(await gateOf(env).unregisterAll(registration, visitor.subject))) return refuse("register");
  return new Response(null, { status: 204, headers: { "Set-Cookie": EXPIRED_COOKIE } });
};

/** 登録を変える経路。POST だけを受ける。初めの 2 つは、まだ登録していないブラウザも使う。 */
export const registrationRoutes: ReadonlyMap<string, Route> = new Map([
  ["/api/register", register],
  ["/api/unregister", unregister],
  ["/api/unregister-all", unregisterAll],
]);

type Visitor =
  | ({ readonly kind: "signedIn" } & SignIn)
  | { readonly kind: "refused"; readonly response: Response };

/** このアプリの画面から、Access でログインした人が送ったものかを確かめる。 */
async function identify(request: Request, env: Env): Promise<Visitor> {
  if (!isFromOurPage(request)) return { kind: "refused", response: refuse("foreignPage") };
  const signIn = await readSignIn(request, readGateConfig(env));
  return signIn === null ? { kind: "refused", response: refuse("signIn") } : { kind: "signedIn", ...signIn };
}

/**
 * ブラウザは、WebSocket と POST には必ず Origin を付け、同じ origin への GET には付けない。
 * https でなければ、途中で番号を読んだり、ページを書き換えたりできるので、この画面とはみなさない。
 */
function isFromOurPage(request: Request): boolean {
  const { protocol, origin: own } = new URL(request.url);
  if (protocol !== "https:") return false;
  const from = request.headers.get("Origin");
  const reads = ["GET", "HEAD"].includes(request.method) && !request.headers.has("Upgrade");
  if (!reads) return from === own;
  const site = request.headers.get("Sec-Fetch-Site");
  return (from === null || from === own) && (site === null || site === "same-origin" || site === "none");
}

async function readCode(request: Request): Promise<string | null> {
  const body: unknown = await request.json().catch(() => null);
  const code = typeof body === "object" && body !== null && "code" in body ? body.code : null;
  return typeof code === "string" && /^[0-9]{6}$/.test(code) ? code : null;
}
