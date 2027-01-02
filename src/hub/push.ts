export type Destination = {
  endpoint: string;
  p256dh: string;
  auth: string;
  origin: string;
  blocked: boolean;
  done: boolean;
};

export type Kind = "blocked" | "done";

/** 通知を受け取るブラウザ。`since` は、その種類を最後にオンにした時刻。 */
export type Subscriber = Destination & { since: Record<Kind, number> };

const ecdh = { name: "ECDH", namedCurve: "P-256" };
const decode = (value: string) => Buffer.from(value, "base64url");
const encode = (value: string) => Buffer.from(value).toString("base64url");
const publicKey = (bytes: Uint8Array) => crypto.subtle.importKey("raw", bytes, ecdh, false, []);

// URL は既定のポートを消すので、元の文字列でホストの終わりまで確かめる。
const service =
  /^https:\/\/(?:fcm\.googleapis\.com|jmt17\.google\.com|(?:[a-z0-9-]+\.)+(?:push\.apple\.com|push\.services\.mozilla\.com|notify\.windows\.com))\/[^\s#\\]+$/i;

/** ブラウザを作る会社のプッシュサービスか。ほかの宛先には、Hub から送らない。 */
export const isPushService = (endpoint: string) => endpoint.length <= 4096 && service.test(endpoint);

/** 画面が送ってきた購読。読めなければ null。 */
export async function destination(
  { endpoint, p256dh, auth, blocked, done }: Record<string, unknown>,
  origin: string,
): Promise<Destination | null> {
  if (
    typeof endpoint !== "string" ||
    !isPushService(endpoint) ||
    typeof blocked !== "boolean" ||
    typeof done !== "boolean" ||
    typeof p256dh !== "string" ||
    !/^[\w-]{87}$/.test(p256dh) ||
    typeof auth !== "string" ||
    !/^[\w-]{22}$/.test(auth)
  )
    return null;
  const key = decode(p256dh);
  if (key[0] !== 4 || key.toString("base64url") !== p256dh || decode(auth).toString("base64url") !== auth) return null;
  if (!(await publicKey(key).catch(() => null))) return null;
  return { endpoint, p256dh, auth, origin, blocked, done };
}

export type Vapid = { key: CryptoKey; publicKey: string };

/** 署名の鍵（JWK）。登録していないか、読めなければ null。読めなければ、`warn` に伝える。 */
export async function vapid(secret: unknown, warn: (line: string) => void = console.warn): Promise<Vapid | null> {
  if (typeof secret !== "string" || secret === "") return null;
  try {
    const jwk = JSON.parse(secret);
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
    return { key, publicKey: Buffer.concat([Buffer.of(4), decode(jwk.x), decode(jwk.y)]).toString("base64url") };
  } catch {
    // わけには値の一部が入ることがあるので、出さない。
    warn("The VAPID_PRIVATE_KEY secret can't be read as a P-256 private key in JWK form");
    return null;
  }
}

async function derive(material: ArrayBuffer, salt: Uint8Array, info: Uint8Array, bits: number) {
  const key = await crypto.subtle.importKey("raw", material, "HKDF", false, ["deriveBits"]);
  return crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, bits);
}

// RFC 8291。1 通を 1 レコードに収め、最後に区切りの 2 を付ける。
export async function encrypt(
  message: string,
  { p256dh, auth }: Pick<Destination, "p256dh" | "auth">,
  salt: Uint8Array,
  sender: CryptoKeyPair,
) {
  const ua = decode(p256dh);
  const server = new Uint8Array((await crypto.subtle.exportKey("raw", sender.publicKey)) as ArrayBuffer);
  const exchange = { name: "ECDH", public: await publicKey(ua) };
  const shared = await crypto.subtle.deriveBits(exchange, sender.privateKey, 256);
  const ikm = await derive(shared, decode(auth), Buffer.concat([Buffer.from("WebPush: info\0"), ua, server]), 256);
  const cek = await derive(ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 128);
  const iv = await derive(ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 96);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, Buffer.from(message + "\x02"));
  return Buffer.concat([salt, Buffer.of(0, 0, 16, 0, 65), server, new Uint8Array(ciphertext)]);
}

export async function sendPush(to: Destination, vapid: Vapid, message: string): Promise<number> {
  try {
    if (Buffer.byteLength(message) > 3993) throw new Error();
    const claims = { aud: new URL(to.endpoint).origin, exp: Math.floor(Date.now() / 1000) + 3600, sub: to.origin };
    const token = encode(JSON.stringify({ typ: "JWT", alg: "ES256" })) + "." + encode(JSON.stringify(claims));
    const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, vapid.key, Buffer.from(token));
    const sender = (await crypto.subtle.generateKey(ecdh, true, ["deriveBits"])) as CryptoKeyPair;
    const body = await encrypt(message, to, crypto.getRandomValues(new Uint8Array(16)), sender);
    const response = await fetch(to.endpoint, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(10000),
      body,
      headers: {
        Authorization: "vapid t=" + token + "." + Buffer.from(signature).toString("base64url") + ", k=" + vapid.publicKey,
        TTL: "3600",
        Urgency: "high",
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
      },
    });
    void response.body?.cancel().catch(() => {});
    if (!response.ok && response.status !== 404 && response.status !== 410) console.warn(`The push service answered ${response.status}`);
    return response.status;
  } catch {
    // わけには endpoint が入ることがあるので、出さない。
    console.warn("Couldn't reach the push service");
    return 0;
  }
}
