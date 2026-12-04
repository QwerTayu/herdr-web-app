import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from "jose";
import type { GateConfig } from "./config.ts";

/** JWT のほうが悪く、ログインし直せば直るもの。ほかの失敗は、公開鍵を取れないなど、こちらで確かめられなかったもの。 */
const BAD_TOKEN = [
  errors.JWTExpired,
  errors.JWTClaimValidationFailed,
  errors.JWTInvalid,
  errors.JWSInvalid,
  errors.JWSSignatureVerificationFailed,
  errors.JWKSNoMatchingKey,
  errors.JWKSMultipleMatchingKeys,
  errors.JOSEAlgNotAllowed,
  errors.JOSENotSupported,
];

/**
 * team の公開鍵。jose が 10 分間取っておき、知らない鍵の JWT が来たら、30 秒に 1 度まで取り直す。
 * 取り直せなければ、前の鍵は使わずに失敗する。
 */
const keysByIssuer = new Map<string, JWTVerifyGetKey>();

function keysOf(issuer: string): JWTVerifyGetKey {
  const known = keysByIssuer.get(issuer);
  if (known) return known;
  const keys = createRemoteJWKSet(new URL("/cdn-cgi/access/certs", issuer));
  keysByIssuer.set(issuer, keys);
  return keys;
}

/** Access でログインした人の ID。ログインし直す必要があれば null。確かめられなければ reject する。 */
export async function readSubject(request: Request, { issuer, audience }: GateConfig): Promise<string | null> {
  const token = request.headers.get("Cf-Access-Jwt-Assertion");
  if (token === null) return null;
  try {
    const { payload } = await jwtVerify(token, keysOf(issuer), {
      algorithms: ["RS256"],
      issuer,
      audience,
      requiredClaims: ["exp"],
    });
    // 人ではなく、サービストークンで入ったときは空になる。
    return typeof payload.sub === "string" && payload.sub !== "" ? payload.sub : null;
  } catch (error) {
    if (!BAD_TOKEN.some((type) => error instanceof type)) throw error;
    // 「unexpected "aud" claim value」のような文で、JWT の中身は入らない。
    console.warn(`Access の JWT を断った: ${error}`);
    return null;
  }
}
