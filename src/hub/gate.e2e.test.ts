// 本番の入口を workerd で動かし、通してはいけないリクエストが、マシンに届く前に断られることを確かめる。
// 本物と違うのは、Access の公開鍵を testing/access.ts が答えることと、vars・secret・MESH だけ。
import { generateKeyPairSync, createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import type { TestHarness } from "wrangler";
import { Authenticator, FakeAccess, makeSigningKey, signedWithPublicKey, unsigned } from "./testing/access.ts";
import { type LocalHub, startHub, type Vars } from "./testing/local-hub.ts";
import { Line, makeKey, startSshd, waitFor } from "./testing/local-ssh.ts";

const ORIGIN = "https://hub.example.com";
const EVIL = "https://evil.example.com";
const COOKIE = "__Host-registration";
const HELLO = `${JSON.stringify({ jsonrpc: "2.0", id: 0, method: "hello", params: {} })}\n`;
const FIFTEEN_MINUTES = 15 * 60_000;

const dir = mkdtempSync(join(tmpdir(), "herdr-gate-"));
const web = join(dir, "web");
const access = new FakeAccess();
const phone = new Authenticator();

const running: { stop(): void }[] = [];
const keep = <T extends { stop(): void }>(server: T): T => {
  running.push(server);
  return server;
};

/** sshd への回線。つながった数を数える。 */
let box: Line;
let vars: Vars;
let main: LocalHub;
/** 登録したブラウザの Cookie。 */
let mine: string;

interface Sent {
  readonly method?: string;
  /** Access が付ける JWT。渡さなければ正しいもの、null なら付けない。 */
  readonly token?: string | null;
  readonly cookie?: string | null;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: unknown;
  readonly hub?: TestHarness;
  readonly origin?: string;
}

/** 送ったもののうち、ログに出てはいけないもの。 */
const secrets = new Set<string>();

async function send(path: string, sent: Sent = {}) {
  const token = sent.token === undefined ? await access.token() : sent.token;
  const { method = "GET", cookie = null, headers = {}, body, hub = main.hub, origin = ORIGIN } = sent;
  if (token) secrets.add(token);
  for (const [value] of cookie?.matchAll(/(?<==)[^;]+/g) ?? []) secrets.add(value);
  // Node の FormData は、Worker の fetch にそのまま渡すと multipart にならない。ここでバイト列にする。
  const multipart = body instanceof FormData ? new Response(body) : null;
  const payload = multipart ? await multipart.arrayBuffer() : typeof body === "string" ? body : JSON.stringify(body);
  const type = multipart?.headers.get("Content-Type");
  // `hub.fetch` は、手元で動かすための中継が、URL の https と Origin を書き換える。Worker に直に渡す。
  const response = await hub.getWorker().fetch(`${origin}${path}`, {
    method,
    headers: {
      ...(token === null ? {} : { "Cf-Access-Jwt-Assertion": token }),
      ...(cookie === null ? {} : { Cookie: cookie }),
      ...(type ? { "Content-Type": type } : {}),
      ...headers,
    },
    ...(body === undefined ? {} : { body: payload }),
  });
  if (!response.webSocket) {
    expect(Object.fromEntries(response.headers)).toMatchObject({
      "cache-control": "no-store",
      "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
      "referrer-policy": "no-referrer",
      "strict-transport-security": "max-age=31536000",
      "x-content-type-options": "nosniff",
    });
  }
  return response;
}

const post = (path: string, sent: Sent = {}) =>
  send(path, { method: "POST", ...sent, headers: { Origin: ORIGIN, ...sent.headers } });

const upgrade = (path: string, sent: Sent = {}) =>
  send(path, { ...sent, headers: { Upgrade: "websocket", Origin: ORIGIN, ...sent.headers } });

async function register(code: string, sent: Sent = {}, browser?: unknown) {
  secrets.add(code);
  const response = await post("/api/register", { ...sent, body: { code, browser } });
  const set = response.headers.get("Set-Cookie");
  const body = response.status === 204 ? null : await response.json();
  return { status: response.status, body, set, cookie: set?.split(";")[0] ?? null, response };
}

/** 登録できることを前提に、新しい登録の Cookie を作る。 */
async function newBrowser(sent: Sent = {}, browser?: unknown): Promise<string> {
  await forgetCodes(sent.hub);
  const { status, cookie } = await register(phone.code(), sent, browser);
  if (status !== 204 || cookie === null) throw new Error(`登録できない: ${status}`);
  return cookie;
}

async function sql(query: string, ...values: (string | number)[]) {
  const storage = await main.hub.getWorker().getDurableObjectStorage("GATE", { name: "gate" });
  return storage.exec(query, ...values);
}

/** 使われた番号と、間違えた回数を忘れさせる。番号が変わるのを 30 秒待たなくて済む。 */
async function forgetCodes(hub = main.hub): Promise<void> {
  const storage = await hub.getWorker().getDurableObjectStorage("GATE", { name: "gate" });
  await storage.exec("UPDATE codes SET last_step = 0, failures = 0, locked_until = 0");
}

/** つないで、`hc connect` の返事が届くまで待つ。 */
async function open(cookie: string, token?: string) {
  const response = await upgrade("/ws/box", { cookie, ...(token === undefined ? {} : { token }) });
  const socket = response.webSocket;
  if (!socket) throw new Error(`WebSocket にならない: ${response.status} ${await response.text()}`);
  let received = "";
  let closed: number | null = null;
  socket.addEventListener("message", ({ data }) => {
    received += typeof data === "string" ? data : Buffer.from(data).toString();
  });
  socket.addEventListener("close", ({ code }) => {
    closed = code;
  });
  socket.accept();
  socket.send(Buffer.from(HELLO));
  await waitFor("hello の返事が届く", () => received.includes('"framed":true'));
  return {
    close: () => socket.close(),
    closeCode: () => closed,
    /** 打ったものが、`hc connect` から返ってくる。 */
    async echoes(text: string) {
      received = "";
      socket.send(Buffer.from(text));
      await waitFor(`${text} が返る`, () => received === text);
    },
  };
}

/** `act` のあと少し待っても、マシンにつながっていないことを確かめる。 */
async function withoutSsh(act: () => Promise<void>): Promise<void> {
  const before = box.accepted;
  await act();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(box.accepted).toBe(before);
}

async function expectRefusal(response: Awaited<ReturnType<typeof send>>, status: number, reason: string): Promise<void> {
  expect(response.status).toBe(status);
  expect(await response.json()).toEqual({ reason });
}

/** マシンの一覧と、マシンへの接続が、どちらも同じ理由で断られる。 */
async function expectRefused(sent: Sent, status: number, reason: string): Promise<void> {
  await withoutSsh(async () => {
    await expectRefusal(await send("/api/machines", sent), status, reason);
    await expectRefusal(await upgrade("/ws/box", sent), status, reason);
  });
}

beforeAll(async () => {
  for (const path of ["web/api", "web/ws"]) mkdirSync(join(dir, path), { recursive: true });
  // 同じ名前の画面のファイルがあっても、/api と /ws は門番に届く。
  for (const path of ["index.html", "api/machines", "ws/box"]) writeFileSync(join(web, path), `file: ${path}`);
  const hostKey = makeKey(dir, "host");
  const login = makeKey(dir, "login");
  const command = [process.execPath, join(import.meta.dirname, "testing/fake-hc.mjs"), join(dir, "hc.log")];
  const sshd = keep(await startSshd({ dir, name: "sshd", hostKeys: [hostKey], login, command }));
  box = keep(await Line.to(sshd.port));
  running.push({ stop: access.install() });
  vars = {
    ACCESS_TEAM_DOMAIN: access.teamDomain,
    ACCESS_AUD: access.audience,
    TOTP_SECRET: phone.secret,
    VAPID_PRIVATE_KEY: JSON.stringify(generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" })),
    MACHINES: {
      box: { address: `127.0.0.1:${box.port}`, user: userInfo().username, hostKey: hostKey.publicKey },
    },
    SSH_KEY: login.privateKey,
    FEEDBACK_FROM: "no-reply@hub.test",
    FEEDBACK_TO: "me@mail.test",
  };
  secrets.add(phone.secret);
  main = keep(await startHub({ vars, web, feedback: true }));
  mine = await newBrowser();
}, 60_000);

afterEach(async () => {
  await waitFor("マシンとの接続がすべて閉じる", () => box.open === 0, 5_000).finally(() => box.cut());
});

afterAll(() => {
  for (const server of running.reverse()) server.stop();
  rmSync(dir, { recursive: true, force: true });
});

describe("通すもの", () => {
  test("ログインした人の登録したブラウザは、一覧を読めて、マシンにつながる", async () => {
    const before = box.accepted;
    const response = await send("/api/machines", { cookie: mine });
    expect({ status: response.status, body: await response.json() }).toEqual({ status: 200, body: { machines: ["box"] } });
    const browser = await open(mine);
    await browser.echoes("typed");
    expect(box.accepted).toBe(before + 1);
    browser.close();
  });

  test("ほかのアプリの Cookie が混ざっていてもよい", async () => {
    const cookie = `CF_Authorization=not-read; ${mine}; theme=dark`;
    expect((await send("/api/machines", { cookie })).status).toBe(200);
  });

  test.each(["HEAD", "POST", "PUT", "DELETE"])("GET だけを受け、%s は 405 で断る。登録がなければ、それも言わない", async (method) => {
    const sent = { method, headers: { Origin: ORIGIN } };
    await withoutSsh(async () => {
      for (const path of ["/api/machines", "/ws/box"]) {
        const response = await send(path, { ...sent, cookie: mine });
        expect([response.status, response.headers.get("Allow")]).toEqual([405, "GET"]);
        expect((await send(path, sent)).status).toBe(403);
        expect((await send(path, { ...sent, cookie: mine, token: null })).status).toBe(401);
      }
    });
  });

  // 同じ親のドメインのほかのサイトは、ブラウザが __Host- の名前とみなさないこの名前で、Cookie を置ける。
  test.each(["2000", "00A0", "FEFF"])("U+%s で始まる名前の、似た Cookie が混ざっていてもよい", async (code) => {
    const name = `${String.fromCodePoint(Number.parseInt(code, 16))}${COOKIE}`;
    const planted = Buffer.from(`${name}=${"A".repeat(43)}`).toString("latin1");
    for (const cookie of [`${mine}; ${planted}`, `${planted}; ${mine}`, `${mine};\t${planted}`]) {
      expect((await send("/api/machines", { cookie })).status).toBe(200);
    }
  });

  test("画面のファイルは、門番を通さずに返す。/api と /ws は、同じ名前のファイルがあっても門番に届く", async () => {
    expect(await (await main.hub.fetch("/")).text()).toBe("file: index.html");
    expect((await main.hub.fetch("/unknown")).status).toBe(404);
    for (const path of ["/api", "/api/machines", "/api/unknown", "/ws", "/ws/box"]) {
      expect((await main.hub.fetch(path)).status).toBe(401);
    }
  });
});

describe("Access の JWT。登録したブラウザでも、正しくなければ 401 で断る", () => {
  const now = () => Math.floor(Date.now() / 1000);
  const impostor = makeSigningKey("current");
  const stranger = makeSigningKey("stranger");

  test.each<[string, () => Promise<string | null>]>([
    ["ない", async () => null],
    ["JWT でない", async () => "not-a-jwt"],
    ["期限切れ", () => access.token({ claims: { exp: now() - 1 } })],
    ["期限がない", () => access.token({ claims: { exp: undefined } })],
    ["まだ始まっていない", () => access.token({ claims: { nbf: now() + 600 } })],
    ["ほかのアプリの aud", () => access.token({ claims: { aud: ["0".repeat(64)] } })],
    ["aud がない", () => access.token({ claims: { aud: undefined } })],
    ["ほかの team の発行元", () => access.token({ claims: { iss: "https://evil.cloudflareaccess.com" } })],
    ["発行元がない", () => access.token({ claims: { iss: undefined } })],
    ["サービストークン（sub が空）", () => access.token({ claims: { sub: "" } })],
    ["sub がない", () => access.token({ claims: { sub: undefined } })],
    ["同じ kid の、別の鍵の署名", () => access.token({ key: impostor })],
    ["公開鍵の一覧にない鍵の署名", () => access.token({ key: stranger })],
    ["署名がない（alg none）", async () => unsigned(await access.token())],
    ["公開鍵を合い言葉にした HS256", async () => signedWithPublicKey(await access.token(), access.key)],
    ["正しい鍵で、RS256 でない", () => access.token({ key: access.looseKey, alg: "RS512" })],
    ["中身を書き換えたもの", async () => {
      const [header, , signature] = (await access.token()).split(".");
      const [, payload] = (await access.token({ claims: { sub: "someone-else" } })).split(".");
      return `${header}.${payload}.${signature}`;
    }],
  ])("%s", async (_, token) => {
    await expectRefused({ token: await token(), cookie: mine }, 401, "signIn");
  });

  test("正しい JWT が、ヘッダーではなく Cookie にあるだけ", async () => {
    const cookie = `${mine}; CF_Authorization=${await access.token()}`;
    await expectRefused({ token: null, cookie }, 401, "signIn");
  });

  test("一覧に alg のない鍵でも、RS256 の署名は通す（上の RS512 は、鍵のせいで断られたのではない）", async () => {
    const token = await access.token({ key: access.looseKey });
    expect((await send("/api/machines", { token, cookie: mine })).status).toBe(200);
  });
});

describe("Access の公開鍵", () => {
  test("取れない間は 503 で断り、取れるようになったら通す。取った鍵は使い回す", { timeout: 20_000 }, async () => {
    const fresh = keep(await startHub({ vars, web }));
    const failures: (() => Response)[] = [
      () => new Response("down", { status: 500 }),
      () => Response.redirect("https://evil.example.com/certs"),
      () => new Response("<html>"),
      () => Response.json({ keys: "none" }),
      () => {
        throw new TypeError("fetch failed");
      },
    ];
    for (const broken of failures) {
      access.broken = broken;
      await expectRefused({ hub: fresh.hub, cookie: mine }, 503, "unavailable");
    }
    access.broken = null;

    const before = access.asked;
    const cookie = await newBrowser({ hub: fresh.hub });
    for (let i = 0; i < 10; i++) expect((await send("/api/machines", { hub: fresh.hub, cookie })).status).toBe(200);
    expect(access.asked).toBe(before + 1);
  });
});

describe("Origin。ログインと登録が揃っていても、ほかのページからなら 403 で断る", () => {
  const refuses = (ask: () => ReturnType<typeof send>) =>
    withoutSsh(async () => expectRefusal(await ask(), 403, "foreignPage"));

  test.each([
    ["ほかのサイト", { Origin: EVIL }],
    ["同じドメインの下のほかのサイト", { Origin: "https://other.hub.example.com" }],
    ["ポートだけが違うページ", { Origin: `${ORIGIN}:8443` }],
    ["https でない同じ名前のページ", { Origin: "http://hub.example.com" }],
    ["中身を隔離した iframe", { Origin: "null" }],
    ["2 つの Origin", { Origin: `${ORIGIN}, ${EVIL}` }],
    ["空の Origin", { Origin: "" }],
  ])("%sからの、WebSocket と POST と GET", async (_, headers) => {
    await refuses(() => upgrade("/ws/box", { cookie: mine, headers }));
    await refuses(() => post("/api/unregister", { cookie: mine, headers }));
    await refuses(() => post("/api/register", { cookie: mine, headers, body: { code: phone.code() } }));
    if (headers.Origin !== "") await refuses(() => send("/api/machines", { cookie: mine, headers }));
    expect((await send("/api/machines", { cookie: mine })).status).toBe(200);
  });

  test("Origin のない WebSocket と POST", async () => {
    await refuses(() => send("/ws/box", { cookie: mine, headers: { Upgrade: "websocket" } }));
    await refuses(() => send("/api/unregister", { cookie: mine, method: "POST" }));
    await refuses(() => send("/api/register", { cookie: mine, method: "POST", body: { code: phone.code() } }));
    expect((await send("/api/machines", { cookie: mine })).status).toBe(200);
  });

  test.each(["cross-site", "same-site"])("Sec-Fetch-Site が %s の GET", (site) =>
    refuses(() => send("/api/machines", { cookie: mine, headers: { "Sec-Fetch-Site": site } })),
  );

  test.each([{}, { "Sec-Fetch-Site": "same-origin" }, { "Sec-Fetch-Site": "none" }, { Origin: ORIGIN }])(
    "この画面からの GET（%j）は通す",
    async (headers) => {
      expect((await send("/api/machines", { cookie: mine, headers })).status).toBe(200);
    },
  );
});

test("https でなければ、ログインと登録が揃っていても、番号を調べる前に 403 で断る", async () => {
  await forgetCodes();
  const origin = "http://hub.example.com";
  const plain = { origin, cookie: mine, headers: { Origin: origin } };
  const code = phone.code();
  await withoutSsh(async () => {
    await expectRefusal(await send("/api/machines", { origin, cookie: mine }), 403, "foreignPage");
    await expectRefusal(await upgrade("/ws/box", plain), 403, "foreignPage");
    await expectRefusal(await post("/api/unregister", plain), 403, "foreignPage");
  });
  expect(await register(code, plain)).toMatchObject({ status: 403, body: { reason: "foreignPage" }, set: null });
  expect(await register(phone.wrongCode(), plain)).toMatchObject({ body: { reason: "foreignPage" } });
  expect(await sql("SELECT last_step, failures FROM codes")).toEqual([{ last_step: 0, failures: 0 }]);
  // 番号は使われていないので、https なら通る。
  expect(await register(code)).toMatchObject({ status: 204 });
});

describe("登録の Cookie。ログインしていても、正しくなければ 403 で断る", () => {
  const unknown = `${COOKIE}=${randomBytes(32).toString("base64url")}`;
  test.each([
    ["ない", () => null],
    ["空", () => `${COOKIE}=`],
    ["形が違う", () => `${COOKIE}=' OR 1=1 --`],
    ["登録にない", () => unknown],
    ["名前が違う", () => mine.replace("__Host-", "")],
    ["2 つある", () => `${mine}; ${unknown}`],
  ])("%s", async (_, cookie) => {
    await expectRefused({ cookie: cookie() }, 403, "register");
  });

  test("ほかの人が登録したもの", async () => {
    const token = await access.token({ claims: { sub: "someone-else" } });
    await expectRefused({ cookie: mine, token }, 403, "register");
    const theirs = await newBrowser({ token });
    expect((await send("/api/machines", { cookie: theirs, token })).status).toBe(200);
    await expectRefused({ cookie: theirs }, 403, "register");
  });

  test("登録から 30 日たったもの。使っていても延びず、Hub からも消える", async () => {
    const before = Date.now();
    const old = await newBrowser();
    const [row] = await sql("SELECT * FROM registrations ORDER BY expires_at DESC LIMIT 1");
    const hash = String(row?.token_hash);
    const thirtyDays = 30 * 24 * 60 * 60 * 1000;
    expect(Number(row?.expires_at)).toBeGreaterThanOrEqual(before + thirtyDays);
    expect(Number(row?.expires_at)).toBeLessThanOrEqual(Date.now() + thirtyDays);

    await sql("UPDATE registrations SET expires_at = ? WHERE token_hash = ?", Date.now() + 60_000, hash);
    expect((await send("/api/machines", { cookie: old })).status).toBe(200);
    await sql("UPDATE registrations SET expires_at = ? WHERE token_hash = ?", Date.now() - 1, hash);
    await expectRefused({ cookie: old }, 403, "register");
    expect(await sql("SELECT * FROM registrations WHERE token_hash = ?", hash)).toEqual([]);
    expect((await send("/api/machines", { cookie: mine })).status).toBe(200);
  });
});

test("門番を通らずに Relay を呼んでも、登録とログインを確かめるまで、マシンのことを何も言わず、つながない", async () => {
  const { RELAY } = await main.hub.getWorker<{ RELAY: DurableObjectNamespace }>().getEnv();
  const ask = (path: string, headers: Record<string, string>) =>
    RELAY.get(RELAY.newUniqueId()).fetch(`${ORIGIN}${path}`, { headers: { Upgrade: "websocket", ...headers } });
  const registration = createHash("sha256").update(mine.split("=")[1] ?? "").digest("base64url");
  const [past, later] = [String(Date.now() - 1), String(Date.now() + 60_000)];
  const refused = [
    {},
    { "X-Registration": registration },
    { "X-Registration": registration, "X-Signed-In-Until": past },
    { "X-Registration": registration, "X-Signed-In-Until": "soon" },
    { "X-Registration": "x", "X-Signed-In-Until": later },
    { "X-Signed-In-Until": later },
  ];
  await withoutSsh(async () => {
    for (const headers of refused) {
      for (const path of ["/ws/box", "/ws/unknown"]) expect((await ask(path, headers)).status).toBe(403);
    }
  });
  const admitted = { "X-Registration": registration, "X-Signed-In-Until": later };
  expect((await ask("/ws/unknown", admitted)).status).toBe(404);
  const { status, webSocket } = await ask("/ws/box", admitted);
  expect(status).toBe(101);
  webSocket?.accept();
  webSocket?.close();
});

describe("登録", () => {
  beforeEach(() => forgetCodes());

  test("正しい番号なら、JavaScript から読めない 30 日の Cookie を渡す。Hub には、そのままでは残さない", async () => {
    const { status, set, cookie } = await register(phone.code());
    expect(status).toBe(204);
    expect(set).toMatch(
      /^__Host-registration=[A-Za-z0-9_-]{43}; Max-Age=2592000; Path=\/; Secure; HttpOnly; SameSite=Strict$/,
    );
    const token = cookie?.split("=")[1] ?? "";
    expect(JSON.stringify(await sql("SELECT * FROM registrations"))).not.toContain(token);
  });

  test("間違った番号なら、登録しない", async () => {
    const before = await sql("SELECT * FROM registrations");
    expect(await register(phone.wrongCode())).toMatchObject({ status: 403, body: { reason: "wrongCode" }, set: null });
    expect(await sql("SELECT * FROM registrations")).toEqual(before);
  });

  test.each([{}, { code: 123456 }, { code: "12345" }, { code: "1234567" }, { code: "１２３４５６" }, "not json", "null"])(
    "番号の形をしていないもの（%j）は、間違いに数えずに断る",
    async (body) => {
      await expectRefusal(await post("/api/register", { body }), 400, "badRequest");
      expect(await sql("SELECT failures FROM codes")).toEqual([{ failures: 0 }]);
    },
  );

  test("使った番号は、もう使えない。その前の番号も使えない", async () => {
    const [previous, code] = [phone.code(-1), phone.code()];
    expect(await register(code)).toMatchObject({ status: 204 });
    expect(await register(code)).toMatchObject({ status: 403, body: { reason: "wrongCode" } });
    expect(await register(previous)).toMatchObject({ status: 403, body: { reason: "wrongCode" } });
  });

  test("同じ番号が同時に 20 個届いても、登録できるのは 1 つだけ", async () => {
    const code = phone.code();
    const results = await Promise.all(Array.from({ length: 20 }, () => register(code)));
    expect(results.filter(({ status }) => status === 204)).toHaveLength(1);
    expect(results.filter(({ set }) => set !== null)).toHaveLength(1);
  });

  test("5 回間違えたら、正しい番号も 15 分断り、次からは倍になる。Gate が動き直しても続き、過ぎれば登録できる", async () => {
    for (let i = 0; i < 4; i++) expect(await register(phone.wrongCode())).toMatchObject({ body: { reason: "wrongCode" } });
    const fifth = await register(phone.wrongCode());
    expect(fifth).toMatchObject({ status: 429, body: { reason: "locked", retryAfterSeconds: 900 } });
    expect(fifth.response.headers.get("Retry-After")).toBe("900");
    expect(await register(phone.code())).toMatchObject({ status: 429, set: null });

    await main.hub.getWorker().evictDurableObject("GATE", { name: "gate" });
    expect(await register(phone.code())).toMatchObject({ status: 429, set: null });
    // 登録したブラウザは、その間も使える。
    expect((await send("/api/machines", { cookie: mine })).status).toBe(200);

    await sql("UPDATE codes SET locked_until = locked_until - ?", FIFTEEN_MINUTES);
    expect(await register(phone.wrongCode())).toMatchObject({ status: 429, body: { retryAfterSeconds: 1800 } });
    await sql("UPDATE codes SET locked_until = locked_until - ?", 2 * FIFTEEN_MINUTES);
    expect(await register(phone.code())).toMatchObject({ status: 204 });
  });

  test("同時に試しても、間違いは全部で 5 回までしか調べない", async () => {
    const results = await Promise.all(Array.from({ length: 30 }, () => register(phone.wrongCode())));
    expect(results.filter(({ status }) => status === 403)).toHaveLength(4);
    expect(results.filter(({ status }) => status === 429)).toHaveLength(26);
    expect(await sql("SELECT failures FROM codes")).toEqual([{ failures: 5 }]);
  });

  test("ログインしていないか、ほかのページからなら、番号を調べない", async () => {
    for (let i = 0; i < 6; i++) {
      expect(await register(phone.wrongCode(), { token: null })).toMatchObject({ status: 401, body: { reason: "signIn" } });
      expect(await register(phone.wrongCode(), { headers: { Origin: EVIL } })).toMatchObject({ status: 403, body: { reason: "foreignPage" } });
    }
    expect(await register(phone.code(), { token: null })).toMatchObject({ status: 401, set: null });
    expect(await register(phone.code())).toMatchObject({ status: 204 });
  });

  test("もう登録したブラウザが登録し直すと、前の登録は使えなくなる", async () => {
    const first = await newBrowser();
    const second = await newBrowser({ cookie: first });
    await expectRefused({ cookie: first }, 403, "register");
    expect((await send("/api/machines", { cookie: second })).status).toBe(200);
  });

  test.each(["/api/register", "/api/unregister"])("%s は POST だけを受ける", async (path) => {
    expect((await send(path, { cookie: mine, headers: { Origin: ORIGIN } })).status).toBe(405);
    expect((await send("/api/machines", { cookie: mine })).status).toBe(200);
  });
});

describe("登録を外す", () => {
  test("Cookie を消し、その登録では入れなくする。ほかの登録には触らない", async () => {
    const leaving = await newBrowser();
    const response = await post("/api/unregister", { cookie: leaving });
    expect(response.status).toBe(204);
    expect(response.headers.get("Set-Cookie")).toBe(
      "__Host-registration=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Strict",
    );
    await expectRefused({ cookie: leaving }, 403, "register");
    expect((await send("/api/machines", { cookie: mine })).status).toBe(200);
    expect((await post("/api/unregister", { cookie: leaving })).status).toBe(204);
  });

  test("ほかの人がログインしたブラウザでは、Cookie だけを消し、登録は持ち主のために残す", async () => {
    const token = await access.token({ claims: { sub: "someone-else" } });
    const response = await post("/api/unregister", { cookie: mine, token });
    expect(response.status).toBe(204);
    expect(response.headers.get("Set-Cookie")).toMatch(/^__Host-registration=; Max-Age=0;/);
    expect((await send("/api/machines", { cookie: mine })).status).toBe(200);

    await newBrowser({ cookie: mine, token });
    expect((await send("/api/machines", { cookie: mine })).status).toBe(200);
  });

  test("ログインしていなければ、外さない", async () => {
    expect((await post("/api/unregister", { cookie: mine, token: null })).status).toBe(401);
    expect((await send("/api/machines", { cookie: mine })).status).toBe(200);
  });

  test("つながっている接続も、外すか 30 日たつか、Access の期限が切れると終わる。ほかの接続は続く", { timeout: 60_000 }, async () => {
    const leaving = await newBrowser();
    const expiring = await newBrowser();
    const [last] = await sql("SELECT token_hash FROM registrations ORDER BY expires_at DESC LIMIT 1");
    const [left, expired, staying] = [await open(leaving), await open(expiring), await open(mine)];
    const soon = Math.floor(Date.now() / 1000) + 3;
    const signedOut = await open(mine, await access.token({ claims: { exp: soon } }));
    expect(box.open).toBe(4);

    await post("/api/unregister", { cookie: leaving });
    await sql("UPDATE registrations SET expires_at = ? WHERE token_hash = ?", Date.now() - 1, String(last?.token_hash));
    const ending = [left, expired, signedOut];
    await waitFor("3 本が閉じる", () => ending.every(({ closeCode }) => closeCode() !== null), 20_000);
    expect(Date.now()).toBeGreaterThanOrEqual(soon * 1000);
    expect(ending.map(({ closeCode }) => closeCode())).toEqual([1011, 1011, 1011]);
    await waitFor("その SSH も切れる", () => box.open === 1);

    // 残る 1 本も、同じころに確かめられている。
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    await staying.echoes("still here");
    staying.close();
  });
});

describe("すべてのブラウザの登録を、一度に外す", () => {
  const PATH = "/api/unregister-all";
  const tokenOf = (sub: string) => access.token({ claims: { sub } });

  test("押したブラウザも、ほかのブラウザも、接続が終わり、登録し直すまで入れない。ほかの人の登録と接続は続く", { timeout: 60_000 }, async () => {
    const token = await tokenOf("leaving");
    const [pressed, forgotten] = [await newBrowser({ token }), await newBrowser({ token })];
    const ending = [await open(pressed, token), await open(forgotten, token)];
    const staying = await open(mine);
    expect(box.open).toBe(3);

    const response = await post(PATH, { cookie: pressed, token });
    expect(response.status).toBe(204);
    expect(response.headers.get("Set-Cookie")).toBe(
      "__Host-registration=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Strict",
    );
    for (const cookie of [pressed, forgotten]) await expectRefused({ cookie, token }, 403, "register");
    await waitFor("2 本が閉じる", () => ending.every(({ closeCode }) => closeCode() !== null), 20_000);
    expect(ending.map(({ closeCode }) => closeCode())).toEqual([1011, 1011]);
    await waitFor("その SSH も切れる", () => box.open === 1);

    // 残る 1 本も、同じころに確かめられている。
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    await staying.echoes("still here");
    staying.close();

    for (const old of [pressed, forgotten]) {
      const cookie = await newBrowser({ token, cookie: old });
      expect((await send("/api/machines", { cookie, token })).status).toBe(200);
    }
  });

  test("間違いが続いて登録を止めている間も外せる。止めた状態は変わらない", async () => {
    const token = await tokenOf("locked");
    const cookie = await newBrowser({ token });
    for (let i = 0; i < 5; i++) await register(phone.wrongCode());
    const locked = await sql("SELECT * FROM codes");
    expect((await post(PATH, { cookie, token })).status).toBe(204);
    expect(await sql("SELECT * FROM codes")).toEqual(locked);
    expect(await register(phone.code(), { token })).toMatchObject({ status: 429, set: null });
  });

  describe("断ったときは、どの登録も残す", () => {
    const unknown = `${COOKIE}=${randomBytes(32).toString("base64url")}`;
    const plain = "http://hub.example.com";
    const refusal = (reason: string) => JSON.stringify({ reason });
    /** 2 人が登録した、3 つのブラウザ。 */
    let registered: Sent[];

    beforeAll(async () => {
      const token = await tokenOf("someone-else");
      registered = [{ cookie: mine }, { cookie: await newBrowser() }, { cookie: await newBrowser({ token }), token }];
    });

    async function expiredBrowser(): Promise<string> {
      const cookie = await newBrowser();
      const hash = createHash("sha256").update(cookie.split("=")[1] ?? "").digest("base64url");
      await sql("UPDATE registrations SET expires_at = ? WHERE token_hash = ?", Date.now() - 1, hash);
      return cookie;
    }

    test.each<[string, number, string, () => ReturnType<typeof send>]>([
      ["登録がない", 403, refusal("register"), () => post(PATH)],
      ["Hub にない登録", 403, refusal("register"), () => post(PATH, { cookie: unknown })],
      ["30 日たった登録", 403, refusal("register"), async () => post(PATH, { cookie: await expiredBrowser() })],
      ["ほかの人の登録", 403, refusal("register"), async () => post(PATH, { cookie: mine, token: await tokenOf("someone-else") })],
      ["ログインしていない", 401, refusal("signIn"), () => post(PATH, { cookie: mine, token: null })],
      ["ほかのサイトから", 403, refusal("foreignPage"), () => post(PATH, { cookie: mine, headers: { Origin: EVIL } })],
      ["Origin がない", 403, refusal("foreignPage"), () => send(PATH, { method: "POST", cookie: mine })],
      ["https でない", 403, refusal("foreignPage"), () => post(PATH, { origin: plain, cookie: mine, headers: { Origin: plain } })],
      ["GET", 405, "Method Not Allowed", () => send(PATH, { cookie: mine, headers: { Origin: ORIGIN } })],
    ])("%s", async (_, status, body, ask) => {
      const response = await ask();
      expect([response.status, await response.text(), response.headers.get("Set-Cookie")]).toEqual([status, body, null]);
      for (const browser of registered) expect((await send("/api/machines", browser)).status).toBe(200);
    });
  });
});

describe("登録したブラウザの一覧と、1 つずつ外すこと", () => {
  const tokenOf = (sub: string) => access.token({ claims: { sub } });
  const hashOf = (cookie: string) => createHash("sha256").update(cookie.split("=")[1] ?? "").digest("base64url");
  const list = async (sent: Sent) => {
    const response = await post("/api/browsers", sent);
    // 確かめるのはテストの中なので、形は決めない。
    return { status: response.status, body: (await response.json()) as any };
  };

  test("その人の登録だけを、新しい順に、種類・登録した日・使った日・切れる日と一緒に出す。登録の Cookie は出さない", async () => {
    const token = await tokenOf("lister");
    const before = Date.now();
    const phoneCookie = await newBrowser({ token }, "Safari · iPhone");
    const pcCookie = await newBrowser({ token }, "Chrome · macOS");
    await newBrowser({ token: await tokenOf("someone-else") }, "Firefox · Linux");

    const { status, body } = await list({ cookie: pcCookie, token });
    expect(status).toBe(200);
    expect(body.browsers.map(({ browser, current }: { browser: string; current: boolean }) => [browser, current])).toEqual([
      ["Chrome · macOS", true],
      ["Safari · iPhone", false],
    ]);
    for (const row of body.browsers) {
      expect(row.id).toMatch(/^[0-9a-f-]{36}$/);
      expect(row.registeredAt).toBeGreaterThanOrEqual(before);
      expect(row.usedAt).toBeGreaterThanOrEqual(row.registeredAt);
      expect(row.expiresAt).toBe(row.registeredAt + 30 * 24 * 60 * 60 * 1000);
    }
    const text = JSON.stringify(body);
    for (const cookie of [phoneCookie, pcCookie]) {
      expect(text).not.toContain(cookie.split("=")[1]);
      expect(text).not.toContain(hashOf(cookie));
    }
  });

  test.each<[string, unknown]>([
    ["改行を含む", "Chrome\nmacOS"],
    ["61 文字", "x".repeat(61)],
    ["文字列でない", { name: "Chrome" }],
  ])("種類が%sときは、種類なしで登録する", async (_, browser) => {
    const token = await tokenOf("odd-label");
    const cookie = await newBrowser({ token }, browser);
    const { body } = await list({ cookie, token });
    expect(body.browsers.find(({ current }: { current: boolean }) => current).browser).toBeNull();
  });

  test("使った時刻は、使うと書き直す。1 分より細かくは書き直さない", async () => {
    const token = await tokenOf("user");
    const cookie = await newBrowser({ token });
    const hash = hashOf(cookie);
    await sql("UPDATE registrations SET used_at = ? WHERE token_hash = ?", 1000, hash);
    const before = Date.now();
    expect((await send("/api/machines", { cookie, token })).status).toBe(200);
    const [row] = await sql("SELECT used_at FROM registrations WHERE token_hash = ?", hash);
    const used = Number(row?.used_at);
    expect(used).toBeGreaterThanOrEqual(before);
    expect((await send("/api/machines", { cookie, token })).status).toBe(200);
    expect(await sql("SELECT used_at FROM registrations WHERE token_hash = ?", hash)).toEqual([{ used_at: used }]);
  });

  test("ほかのブラウザの登録を外すと、そのブラウザは入れなくなり、つながっている接続も終わる。頼んだブラウザの Cookie は消さない", { timeout: 60_000 }, async () => {
    const token = await tokenOf("remover");
    const [here, there] = [await newBrowser({ token }), await newBrowser({ token })];
    const connection = await open(there, token);
    const { body } = await list({ cookie: here, token });
    const { id } = body.browsers.find(({ current }: { current: boolean }) => !current);

    const response = await post("/api/unregister-browser", { cookie: here, token, body: { id } });
    expect([response.status, response.headers.get("Set-Cookie")]).toEqual([204, null]);
    await expectRefused({ cookie: there, token }, 403, "register");
    await waitFor("接続が閉じる", () => connection.closeCode() !== null, 20_000);
    expect((await send("/api/machines", { cookie: here, token })).status).toBe(200);
    expect((await list({ cookie: here, token })).body.browsers).toHaveLength(1);
  });

  describe("断ったときは、どの登録も残す", () => {
    /** ほかの人の登録の id と、その人の Cookie。 */
    let victim: { id: string; cookie: string; token: string };

    beforeAll(async () => {
      const token = await tokenOf("victim");
      const cookie = await newBrowser({ token });
      const { body } = await list({ cookie, token });
      victim = { id: body.browsers[0].id, cookie, token };
    });

    test.each<[string, number, () => ReturnType<typeof send>]>([
      ["ほかの人の登録の id", 204, () => post("/api/unregister-browser", { cookie: mine, body: { id: victim.id } })],
      ["登録していないブラウザから", 403, () => post("/api/unregister-browser", { body: { id: victim.id }, token: victim.token })],
      ["id の形が違う", 400, () => post("/api/unregister-browser", { cookie: victim.cookie, token: victim.token, body: { id: "x" } })],
      ["ログインしていない", 401, () => post("/api/unregister-browser", { cookie: victim.cookie, token: null, body: { id: victim.id } })],
      ["ほかのサイトから", 403, () => post("/api/unregister-browser", { cookie: victim.cookie, token: victim.token, headers: { Origin: EVIL }, body: { id: victim.id } })],
    ])("%s", async (_, status, ask) => {
      expect((await ask()).status).toBe(status);
      expect((await send("/api/machines", { cookie: victim.cookie, token: victim.token })).status).toBe(200);
    });

    test("一覧も、登録していないブラウザ・ログインしていない・ほかのサイトからは断る", async () => {
      const { cookie, token } = victim;
      expect(await list({ token })).toEqual({ status: 403, body: { reason: "register" } });
      expect(await list({ cookie, token: null })).toEqual({ status: 401, body: { reason: "signIn" } });
      expect(await list({ cookie, token, headers: { Origin: EVIL } })).toEqual({ status: 403, body: { reason: "foreignPage" } });
      expect((await send("/api/browsers", { cookie, token, headers: { Origin: ORIGIN } })).status).toBe(405);
    });
  });

  test("v1.2.0 より前の登録も、Gate が動き直すと一覧に出る。種類と使った日は空で、登録した日は切れる日の 30 日前", async () => {
    const token = await tokenOf("old-timer");
    const cookie = await newBrowser({ token }, "Chrome · macOS");
    const rows = await sql("SELECT token_hash, subject, expires_at FROM registrations");
    await sql("DROP TABLE registrations");
    await sql("CREATE TABLE registrations (token_hash TEXT PRIMARY KEY, subject TEXT NOT NULL, expires_at INTEGER NOT NULL)");
    for (const row of rows) await sql("INSERT INTO registrations VALUES (?, ?, ?)", String(row.token_hash), String(row.subject), Number(row.expires_at));
    await main.hub.getWorker().evictDurableObject("GATE", { name: "gate" });

    const { body } = await list({ cookie, token });
    const [old] = body.browsers;
    expect(old).toMatchObject({ browser: null, current: true });
    expect(old.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(old.registeredAt).toBe(old.expiresAt - 30 * 24 * 60 * 60 * 1000);
    // 一覧を読んだのも使ったうちなので、使った日は入る。
    expect(old.usedAt).toBeGreaterThan(0);
    expect((await send("/api/machines", { cookie: mine })).status).toBe(200);
  });
});

describe("フィードバック", () => {
  const tokenOf = (sub: string) => access.token({ claims: { sub } });
  const feedback = (fields: Record<string, string | Blob> = { text: "パネルが切れる" }) => {
    const form = new FormData();
    for (const [name, value] of Object.entries(fields)) form.append(name, value);
    return form;
  };
  const sendFeedback = (sent: Sent, body: FormData = feedback()) => post("/api/feedback", { ...sent, body });
  const sentCount = async (sub: string) => Number((await sql("SELECT COUNT(*) AS n FROM feedback_sends WHERE subject = ?", sub))[0]?.n);

  test("登録したブラウザから、文と画像を送れる。メールを送ったわけの記録に、書いた文は出ない", async () => {
    const token = await tokenOf("writer");
    const cookie = await newBrowser({ token });
    const png = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], { type: "image/png" });
    const response = await sendFeedback({ cookie, token }, feedback({ text: "秘密の感想", version: "1.3.0", browser: "Chrome · macOS", screen: "1280×800", image: png }));
    expect(response.status).toBe(204);
    expect(await sentCount("writer")).toBe(1);
    expect(main.hub.getLogs().map(({ message }) => message).join("\n")).not.toContain("秘密の感想");
  });

  test("画面の欄に入る 1 万字は、改行を含んでも送れる。multipart は改行を CRLF にして送る", async () => {
    const token = await tokenOf("lines");
    const cookie = await newBrowser({ token });
    // 欄の値と同じく LF で書く。送るときに CRLF になり、1 行につき 1 文字増える。
    const text = `${"x".repeat(99)}\n`.repeat(100);
    expect(text.length).toBe(10_000);
    expect((await sendFeedback({ cookie, token }, feedback({ text }))).status).toBe(204);
  });

  test("1 人が 1 時間に送れるのは 10 通まで。形の違うものは数えない。ほかの人は送れる", async () => {
    const token = await tokenOf("chatty");
    const cookie = await newBrowser({ token });
    expect((await sendFeedback({ cookie, token }, feedback({ text: " " }))).status).toBe(400);
    for (let i = 0; i < 10; i++) expect((await sendFeedback({ cookie, token })).status).toBe(204);
    const eleventh = await sendFeedback({ cookie, token });
    expect([eleventh.status, await eleventh.json()]).toEqual([429, { reason: "tooMany" }]);
    expect(await sentCount("chatty")).toBe(10);
    // 1 時間たてば、また送れる。
    await sql("UPDATE feedback_sends SET sent_at = sent_at - ? WHERE subject = ?", 60 * 60 * 1000, "chatty");
    expect((await sendFeedback({ cookie, token })).status).toBe(204);
    expect((await sendFeedback({ cookie: mine })).status).toBe(204);
  });

  test.each<[string, number, string, () => Promise<Sent>]>([
    ["登録していないブラウザ", 403, "register", async () => ({ token: await tokenOf("stranger") })],
    ["ほかの人の登録", 403, "register", async () => ({ cookie: mine, token: await tokenOf("stranger") })],
    ["ログインしていない", 401, "signIn", async () => ({ cookie: mine, token: null })],
    ["ほかのサイトから", 403, "foreignPage", async () => ({ cookie: mine, headers: { Origin: EVIL } })],
  ])("%s からは断り、数えない", async (_, status, reason, sent) => {
    const before = await sentCount("stranger");
    const response = await sendFeedback(await sent());
    expect([response.status, await response.json()]).toEqual([status, { reason }]);
    expect(await sentCount("stranger")).toBe(before);
  });

  test("GET では受けない", async () => {
    expect((await send("/api/feedback", { cookie: mine, headers: { Origin: ORIGIN } })).status).toBe(405);
  });

  test("送る設定のない Hub でも、登録していないブラウザには登録を求める。登録したブラウザには、設定がないと言う", async () => {
    const { hub } = keep(await startHub({ vars, web }));
    const stranger = await sendFeedback({ hub, token: await tokenOf("stranger") });
    expect([stranger.status, await stranger.json()]).toEqual([403, { reason: "register" }]);
    const registered = await sendFeedback({ hub, cookie: await newBrowser({ hub }) });
    expect([registered.status, await registered.json()]).toEqual([503, { reason: "feedbackOff" }]);
  });

  test("送る設定が間違っていれば、設定がないと答え、直すところはログにだけ書く。ほかの経路は変わらない", async () => {
    const { FEEDBACK_TO: _, ...withoutTo } = vars;
    const { hub } = keep(await startHub({ vars: withoutTo, web, feedback: true }));
    const cookie = await newBrowser({ hub });
    const response = await sendFeedback({ hub, cookie }, feedback({ text: "秘密の感想 2" }));
    expect([response.status, await response.json()]).toEqual([503, { reason: "feedbackOff" }]);
    expect((await send("/api/machines", { hub, cookie })).status).toBe(200);
    const log = hub.getLogs().map(({ message }) => message).join("\n");
    expect(log).toContain("FEEDBACK_TO");
    expect(log).not.toContain("秘密の感想 2");
  });
});

describe("設定が足りないか間違っていれば、登録したブラウザも断る", () => {
  test.each<[string, Vars, string]>([
    ["ACCESS_TEAM_DOMAIN がない", { ACCESS_TEAM_DOMAIN: "" }, "ACCESS_TEAM_DOMAIN"],
    ["ACCESS_TEAM_DOMAIN が Access のドメインでない", { ACCESS_TEAM_DOMAIN: "evil.example.com" }, "ACCESS_TEAM_DOMAIN"],
    ["ACCESS_AUD がない", { ACCESS_AUD: "" }, "ACCESS_AUD"],
    ["TOTP_SECRET がない", { TOTP_SECRET: "" }, "TOTP_SECRET"],
    ["TOTP_SECRET が短い", { TOTP_SECRET: "GEZDGNBVGY3TQOJQ" }, "TOTP_SECRET"],
  ])("%s", async (_, change, place) => {
    const { hub } = keep(await startHub({ vars: { ...vars, ...change }, web }));
    await withoutSsh(async () => {
      const asks = [
        send("/api/machines", { hub, cookie: mine }),
        upgrade("/ws/box", { hub, cookie: mine }),
        post("/api/register", { hub, body: { code: phone.code() } }),
      ];
      for (const response of await Promise.all(asks)) {
        expect(response.status).toBe(500);
        expect(await response.json()).toEqual({ reason: "misconfigured", problem: expect.stringContaining(place) });
      }
    });
  });

  test("門番を通ったあとで、マシンの設定が間違っているとわかったとき", async () => {
    const { hub } = keep(await startHub({ vars: { ...vars, SSH_KEY: "" }, web }));
    const cookie = await newBrowser({ hub });
    await withoutSsh(async () => {
      expect(await (await upgrade("/ws/box", { hub, cookie })).text()).toContain("SSH_KEY");
      // 断られる人には、マシンの設定のことを何も言わない。
      expect((await upgrade("/ws/box", { hub })).status).toBe(403);
    });
  });
});

test("Hub のログには、断ったわけがあり、JWT・Cookie・番号・種がない", () => {
  const log = main.hub.getLogs().map(({ level, message }) => `${level}: ${message}`).join("\n");
  expect(log).toContain("Registration refused: locked");
  expect(log).toContain('Rejected the Access JWT: JWTClaimValidationFailed: unexpected "aud" claim value');
  expect(log).not.toMatch(/uncaught|unhandled/i);
  expect(secrets.size).toBeGreaterThan(20);
  for (const secret of secrets) expect(log).not.toContain(secret);
});

test("通知の設定とテスト送信は、画面からの登録済みの POST だけを通す", async () => {
  await withoutSsh(async () => {
    for (const path of ["/api/push", "/api/push/save", "/api/push/off", "/api/push/test"]) {
      expect((await send(path, { cookie: mine })).status).toBe(405);
      expect((await post(path, { cookie: mine, headers: { Origin: EVIL } })).status).toBe(403);
      expect((await post(path, { cookie: mine, token: null })).status).toBe(401);
      expect((await post(path)).status).toBe(403);
    }
  });
});

test("購読は同じ人の登録し直しで引き継ぎ、登録と一緒に消える", async () => {
  const cookie = await newBrowser();
  const key = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ format: "jwk" });
  const body = {
    endpoint: "https://web.push.apple.com/test",
    auth: randomBytes(16).toString("base64url"),
    p256dh: Buffer.concat([Buffer.of(4), Buffer.from(key.x!, "base64url"), Buffer.from(key.y!, "base64url")]).toString("base64url"),
    blocked: true,
    done: false,
  };
  const unknown = await post("/api/push/save", { cookie, body: { ...body, endpoint: "https://push.example.com/test" } });
  expect([unknown.status, await unknown.json()]).toEqual([400, { reason: "pushServiceUnknown" }]);
  expect((await post("/api/push/save", { cookie, body })).status).toBe(200);
  const next = await newBrowser({ cookie });
  expect(await (await post("/api/push", { cookie: next })).json()).toMatchObject({ settings: { blocked: true, done: false } });
  expect((await post("/api/unregister", { cookie: next })).status).toBe(204);
  expect(await sql("SELECT id FROM registrations WHERE push IS NOT NULL")).toEqual([]);
});
