import { createHash, randomBytes } from "node:crypto";

/** 登録してから切れるまで。使っていても延びない。 */
export const REGISTRATION_SECONDS = 30 * 24 * 60 * 60;

/** `__Host-` で始まる Cookie は、ほかのサブドメインから上書きできない。 */
const NAME = "__Host-registration";
const ATTRIBUTES = "Path=/; Secure; HttpOnly; SameSite=Strict";

/** 登録したブラウザに持たせる、256 ビットの乱数。Hub には、そのハッシュだけを残す。 */
export function newToken(): string {
  return randomBytes(32).toString("base64url");
}

export function hashOf(token: string): string {
  return createHash("sha256").update(token).digest("base64url");
}

/**
 * Cookie にある登録の、ハッシュ。なければ null。
 * 落とすのは空白とタブだけ。U+2000 なども落とすと、ほかのサブドメインが、それで始まる名前で登録の Cookie を 2 つに見せられる。
 */
export function readTokenHash(request: Request): string | null {
  const tokens = (request.headers.get("Cookie") ?? "")
    .split(/;[ \t]*/)
    .filter((pair) => pair.startsWith(`${NAME}=`))
    .map((pair) => pair.slice(NAME.length + 1));
  const [token] = tokens;
  if (token === undefined || tokens.length > 1 || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  return hashOf(token);
}

export function cookieFor(token: string): string {
  return `${NAME}=${token}; Max-Age=${REGISTRATION_SECONDS}; ${ATTRIBUTES}`;
}

/** ブラウザから Cookie を消す。 */
export const EXPIRED_COOKIE = `${NAME}=; Max-Age=0; ${ATTRIBUTES}`;
