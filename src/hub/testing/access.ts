// Cloudflare Access と認証アプリの代わり。鍵と種は、その場で作る。
import { createHmac, generateKeyPairSync, type KeyObject, randomBytes } from "node:crypto";
import { SignJWT } from "jose";

/** RS256 と RS512 のどちらにも使える、RSA の鍵。 */
interface SigningKey {
  readonly kid: string;
  readonly privateKey: KeyObject;
  readonly publicKey: KeyObject;
}

export function makeSigningKey(kid: string): SigningKey {
  return { kid, ...generateKeyPairSync("rsa", { modulusLength: 2048 }) };
}

interface TokenOptions {
  readonly key?: SigningKey;
  readonly alg?: string;
  /** 正しい中身のうち、変えるもの。undefined にした項目は、入らない。 */
  readonly claims?: Readonly<Record<string, unknown>>;
}

/**
 * Access の team。Hub が公開鍵を取りに来る URL は本番と同じで、テストの中ではここが答える。
 * wrangler の test harness は、Worker の外への fetch を、このプロセスの `globalThis.fetch` で送る。
 */
export class FakeAccess {
  // wrangler.example.jsonc の例の値は readGateConfig が断るので、別の名前にする。
  readonly teamDomain = "test-team.cloudflareaccess.com";
  readonly audience = randomBytes(32).toString("hex");
  readonly key = makeSigningKey("current");
  /** 公開鍵の一覧に `alg` がない鍵。 */
  readonly looseKey = makeSigningKey("loose");
  /** 公開鍵を取りに来た回数。 */
  asked = 0;
  /** 公開鍵の一覧の代わりに返すもの。 */
  broken: (() => Response) | null = null;

  /** 返した関数を呼ぶと、元に戻る。 */
  install(): () => void {
    const real = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.href !== `https://${this.teamDomain}/cdn-cgi/access/certs`) return real(input, init);
      this.asked++;
      return this.broken?.() ?? Response.json({ keys: [{ ...jwk(this.key), alg: "RS256" }, jwk(this.looseKey)] });
    };
    return () => {
      globalThis.fetch = real;
    };
  }

  /** ログインした人に Access が付ける JWT。 */
  token({ key = this.key, alg = "RS256", claims = {} }: TokenOptions = {}): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const payload = {
      iss: `https://${this.teamDomain}`,
      aud: [this.audience],
      sub: "me",
      type: "app",
      iat: now,
      nbf: now,
      exp: now + 3600,
      ...claims,
    };
    return new SignJWT(payload).setProtectedHeader({ alg, kid: key.kid, typ: "JWT" }).sign(key.privateKey);
  }
}

const jwk = ({ kid, publicKey }: SigningKey) => ({ ...publicKey.export({ format: "jwk" }), kid, use: "sig" });

/** 署名を付けない JWT。 */
export function unsigned(token: string): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  return `${header}.${token.split(".")[1]}.`;
}

/** 公開鍵を、HS256 の合い言葉として使った JWT。 */
export function signedWithPublicKey(token: string, { kid, publicKey }: SigningKey): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", kid, typ: "JWT" })).toString("base64url");
  const body = `${header}.${token.split(".")[1]}`;
  const secret = publicKey.export({ format: "pem", type: "spki" });
  return `${body}.${createHmac("sha256", secret).update(body).digest("base64url")}`;
}

/** 種を 1 つ持ち、番号を出す。 */
export class Authenticator {
  readonly #seed = randomBytes(20);

  /** base32 にした種。 */
  get secret(): string {
    const bits = [...this.#seed].map((byte) => byte.toString(2).padStart(8, "0")).join("");
    return (bits.match(/.{5}/g) ?? []).map((five) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"[Number.parseInt(five, 2)]).join("");
  }

  /** 今の番号。`steps` に -1 を渡すと、1 つ前の番号。 */
  code(steps = 0): string {
    const counter = Math.floor(Date.now() / 30_000) + steps;
    const message = Buffer.from(counter.toString(16).padStart(16, "0"), "hex");
    const digest = createHmac("sha1", this.#seed).update(message).digest();
    const at = (digest.at(-1) ?? 0) % 16;
    const number = Number.parseInt(digest.subarray(at, at + 4).toString("hex"), 16) % 2 ** 31;
    return String(number).slice(-6).padStart(6, "0");
  }

  /** 今と前後の番号のどれでもない番号。 */
  wrongCode(): string {
    const right = [-2, -1, 0, 1, 2].map((steps) => this.code(steps));
    return ["000000", "111111", "222222", "333333", "444444", "555555"].find((code) => !right.includes(code)) ?? "";
  }
}
