import { expect, test, vi } from "vitest";
import { destination, encrypt, vapid, sendPush } from "./push.ts";

// RFC 8291 Appendix A
const p256dh = "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4";
const auth = "BTBZMqHH6r4Tts7J_aSIgg";
const origin = "https://example.com";
const to = { endpoint: "https://web.push.apple.com/test", p256dh, auth, blocked: true, done: false, origin };
const raw = Buffer.from("BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8", "base64url");
const jwk = {
  kty: "EC",
  crv: "P-256",
  x: raw.subarray(1, 33).toString("base64url"),
  y: raw.subarray(33).toString("base64url"),
  d: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
};

test("RFC 8291 付録 A のヘッダーと暗号文になる", async () => {
  const algorithm = { name: "ECDH", namedCurve: "P-256" };
  const sender = {
    privateKey: await crypto.subtle.importKey("jwk", jwk, algorithm, false, ["deriveBits"]),
    publicKey: await crypto.subtle.importKey("raw", raw, algorithm, true, []),
  };
  const body = await encrypt("When I grow up, I want to be a watermelon", to, Buffer.from("DGv6ra1nlYgDCS1FRnbzlw", "base64url"), sender);
  expect(body.subarray(0, 86).toString("base64url")).toBe(
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  );
  expect(body.subarray(86).toString("base64url")).toBe("8pfeW0KbunFT06SuDKoJH9Ql87S1QUrdirN6GcG7sFz1y1sqLgVi1VhjVkHsUoEsbI_0LpXMuGvnzQ");
});

test("送り先のホスト、ポートと鍵を確かめる", async () => {
  for (const host of ["web.push.apple.com", "fcm.googleapis.com", "jmt17.google.com", "a.push.services.mozilla.com", "a.notify.windows.com"]) {
    const endpoint = "https://" + host + "/test";
    expect(await destination({ ...to, endpoint }, origin)).toEqual({ ...to, endpoint });
  }
  for (const endpoint of [
    "http://web.push.apple.com/test",
    "https://push.apple.com/x",
    "https://web.push.apple.com.example.com/x",
    "https://example.com/x",
    "https://web.push.apple.com:443/x",
    "https://web.push.apple.com:81/x",
    "https://web.push.apple.com@example.com/x",
    "https://example.com@web.push.apple.com/x",
    "https://web.push.apple.com/x#y",
  ]) {
    expect(await destination({ ...to, endpoint }, origin)).toBeNull();
  }
  for (const invalid of [{ auth: "" }, { auth: auth + "=" }, { p256dh: "" }, { p256dh: "BA" + "A".repeat(85) }, { done: 1 }])
    expect(await destination({ ...to, ...invalid }, origin)).toBeNull();
});

test("転送せず、登録時の origin を署名に含める", async () => {
  const keys = await vapid(JSON.stringify(jwk));
  expect(keys?.publicKey).toBe(raw.toString("base64url"));
  const sent = vi.fn(async (_url: string, _options: RequestInit) => new Response(null, { status: 201 }));
  vi.stubGlobal("fetch", sent);
  try {
    expect(await sendPush(to, keys!, "{}")).toBe(201);
    const [url, options] = sent.mock.calls[0]!;
    expect(url).toBe(to.endpoint);
    expect(options).toMatchObject({ redirect: "manual", headers: { TTL: "3600", Urgency: "high", "Content-Encoding": "aes128gcm" } });
    const token = new Headers(options.headers).get("Authorization")!.split(",")[0]!.slice(8);
    const [header, claims, signature] = token.split(".");
    expect(JSON.parse(Buffer.from(claims!, "base64url").toString())).toMatchObject({ aud: new URL(url).origin, sub: origin });
    const key = await crypto.subtle.importKey("raw", raw, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    expect(
      await crypto.subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        key,
        Buffer.from(signature!, "base64url"),
        Buffer.from(header + "." + claims),
      ),
    ).toBe(true);
  } finally {
    vi.unstubAllGlobals();
  }
});

test("読めない鍵は、値を出さずにログに書く。登録していないだけなら書かない", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  expect(await vapid(undefined)).toBeNull();
  expect(await vapid("")).toBeNull();
  expect(warn).not.toHaveBeenCalled();
  for (const secret of ["SECRET", JSON.stringify({ ...jwk, d: "SECRET" })]) expect(await vapid(secret)).toBeNull();
  expect(warn).toHaveBeenCalledTimes(2);
  expect(warn.mock.calls.flat().join()).not.toContain("SECRET");
  warn.mockRestore();
});
