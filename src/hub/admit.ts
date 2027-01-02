import { readSignIn, type SignIn } from "./access.ts";
import { ConfigError, readGateConfig } from "./config.ts";
import { cookieFor, EXPIRED_COOKIE, hashOf, newToken, readTokenHash } from "./cookie.ts";
import { FEEDBACK_LIMITS, type FeedbackConfig, feedbackEmail, readFeedback, readFeedbackConfig } from "./feedback.ts";
import { gateOf } from "./gate.ts";
import type { Admit, Env, Route } from "./hub.ts";
import { type Destination, destination, isPushService, sendPush, vapid } from "./push.ts";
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

/** 認証アプリの番号を確かめて、このブラウザを登録する。 */
const register: Route = async (request, env) => {
  const visitor = await identify(request, env);
  if (visitor.kind !== "signedIn") return visitor.response;
  const body = await readBody(request);
  const code = readCode(body);
  if (code === null) return refuse("badRequest");

  const token = newToken();
  const result = await gateOf(env).register({
    code,
    subject: visitor.subject,
    tokenHash: hashOf(token),
    replaces: readTokenHash(request),
    browser: readBrowser(body),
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

/** ログインしている人の、登録したブラウザの一覧。登録したブラウザからだけ受ける。 */
const browsers: Route = async (request, env) => {
  const visitor = await identify(request, env);
  if (visitor.kind !== "signedIn") return visitor.response;
  const registration = readTokenHash(request);
  const list = registration === null ? null : await gateOf(env).browsersOf(registration, visitor.subject);
  return list === null ? refuse("register") : Response.json({ browsers: list });
};

/**
 * ログインしている人の、ほかのブラウザの登録を 1 つ外す。つながっている接続は、Relay が気づいて切る。
 * すべてを外すのと同じく、登録したブラウザからだけ受ける。
 */
const unregisterOne: Route = async (request, env) => {
  const visitor = await identify(request, env);
  if (visitor.kind !== "signedIn") return visitor.response;
  const id = readId(await readBody(request));
  if (id === null) return refuse("badRequest");
  const registration = readTokenHash(request);
  if (registration === null || !(await gateOf(env).unregisterById(registration, visitor.subject, id))) return refuse("register");
  return new Response(null, { status: 204 });
};

/**
 * Settings の Feedback から届いた文と画像を、メールで送る。登録したブラウザからだけ受ける。
 * 送れる数を数えるのは、中身を確かめたあと。形の違うものでは、数を減らさない。
 */
const feedback: Route = async (request, env) => {
  const visitor = await identify(request, env);
  if (visitor.kind !== "signedIn") return visitor.response;
  const registration = readTokenHash(request);
  const gate = gateOf(env);
  // 登録していないブラウザには、この Hub の設定のことを言わない。大きな本文も、読む前に断る。
  if (registration === null || (await gate.ownerOf(registration)) !== visitor.subject) return refuse("register");
  const config = feedbackConfigOf(env);
  if (config === null) return refuse("feedbackOff");
  const form = await request.formData().catch(() => null);
  const sent = form && (await readFeedback(form));
  if (!sent) return refuse("badRequest");
  const turn = await gate.takeFeedbackTurn(registration, visitor.subject, FEEDBACK_LIMITS.perHour);
  if (turn !== "ok") return refuse(turn);
  try {
    await config.mail.send(feedbackEmail(config, sent));
  } catch (error) {
    // 送れなかったわけ（E_RATE_LIMIT_EXCEEDED など）は残す。書いた文は残さない。
    console.error(`Couldn't send feedback: ${error instanceof Error ? error.message : error}`);
    return refuse("sendFailed");
  }
  return new Response(null, { status: 204 });
};

/**
 * 送る設定。間違っていても、使えないのはフィードバックだけなので、Hub 全体の設定の間違い（500）にはしない。
 * 画面には設定がないと答え、直すところはログにだけ書く。
 */
function feedbackConfigOf(env: Env): FeedbackConfig | null {
  try {
    return readFeedbackConfig(env);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    console.error(`Feedback is misconfigured: ${error.message}`);
    return null;
  }
}

/** プッシュ通知の設定を読む、保存する、消す、試しに 1 通送る。登録済みのブラウザの、自分の分だけを扱う。 */
function push(action: "settings" | "save" | "off" | "test"): Route {
  return async (request, env) => {
    const visitor = await identify(request, env);
    if (visitor.kind !== "signedIn") return visitor.response;
    const hash = readTokenHash(request);
    const gate = gateOf(env);
    if (!hash || (await gate.ownerOf(hash)) !== visitor.subject) return refuse("register");
    // 見回りの Durable Object がなければ、鍵があっても、何も届かない。
    const keys = env.WATCHER ? await vapid(env.VAPID_PRIVATE_KEY) : null;
    if (!keys && action !== "off") return refuse("pushOff");
    let change: Destination | null | undefined = action === "off" ? null : undefined;
    if (action === "save") {
      const body = await readBody(request);
      if (typeof body.endpoint === "string" && !isPushService(body.endpoint)) return refuse("pushServiceUnknown");
      change = await destination(body, new URL(request.url).origin);
      if (!change) return refuse("badRequest");
    }
    const current = await gate.subscription(hash, visitor.subject, change);
    if (!current) return refuse("register");
    let { to } = current;
    if (action === "test" && keys) {
      if (!to) return refuse("badRequest");
      const status = await sendPush(to, keys, JSON.stringify({ title: "Herdr", body: "Test notification" }));
      if (status === 404 || status === 410) {
        await gate.expiredPush([to.endpoint]);
        // 送れなかったことは、設定が消えたことで画面に伝わる。
        to = null;
      } else if (status < 200 || status >= 300) return refuse("sendFailed");
    }
    return Response.json({ publicKey: keys?.publicKey ?? null, settings: to && { blocked: to.blocked, done: to.done } });
  };
}

/**
 * 門番が自分で答える経路。POST だけを受ける。初めの 2 つは、まだ登録していないブラウザも使う。
 * 一覧も、ほかの経路と同じく Origin を確かめたいので POST にする。
 */
export const registrationRoutes: ReadonlyMap<string, Route> = new Map([
  ["/api/register", register],
  ["/api/unregister", unregister],
  ["/api/unregister-all", unregisterAll],
  ["/api/browsers", browsers],
  ["/api/unregister-browser", unregisterOne],
  ["/api/feedback", feedback],
  ["/api/push", push("settings")],
  ["/api/push/save", push("save")],
  ["/api/push/off", push("off")],
  ["/api/push/test", push("test")],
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

async function readBody(request: Request): Promise<Record<string, unknown>> {
  const body: unknown = await request.json().catch(() => null);
  return typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
}

function readCode({ code }: Record<string, unknown>): string | null {
  return typeof code === "string" && /^[0-9]{6}$/.test(code) ? code : null;
}

/** 画面が送る、ブラウザの種類。見せるだけなので、読めなければ黙って捨てる。 */
function readBrowser({ browser }: Record<string, unknown>): string | null {
  return typeof browser === "string" && /^[^\p{C}\p{Zl}\p{Zp}]{1,60}$/u.test(browser) ? browser : null;
}

function readId({ id }: Record<string, unknown>): string | null {
  return typeof id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id) ? id : null;
}
