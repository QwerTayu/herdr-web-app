import { afterEach, expect, test, vi } from "vitest";
import { requestPush, subscribe } from "./push.ts";

afterEach(() => void vi.unstubAllGlobals());

const key = Uint8Array.from({ length: 65 }, (_, i) => (i === 0 ? 4 : i));
const publicKey = btoa(String.fromCharCode(...key)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

/** ブラウザに、`old` の鍵で取った購読が残っている。 */
function browser(old: Uint8Array) {
  const subscriptionOf = (name: string, bytes: Uint8Array) => ({
    options: { applicationServerKey: new Uint8Array(bytes).buffer },
    unsubscribe: vi.fn(async () => true),
    toJSON: () => ({ endpoint: `https://push.example.com/${name}`, keys: { p256dh: "p", auth: "a" } }),
  });
  const kept = subscriptionOf("old", old);
  const pushManager = { getSubscription: async () => kept, subscribe: vi.fn(async () => subscriptionOf("new", key)) };
  vi.stubGlobal("navigator", { serviceWorker: { register: async () => {}, ready: Promise.resolve({ pushManager }) } });
  return { kept };
}

test("種類を変えるだけなら、今の購読のまま保存する", async () => {
  const { kept } = browser(key);
  expect(await subscribe(publicKey, false)).toEqual({ endpoint: "https://push.example.com/old", p256dh: "p", auth: "a" });
  expect(kept.unsubscribe).not.toHaveBeenCalled();
});

test("オンにし直すときは、残っている購読を捨てて取り直す", async () => {
  const { kept } = browser(key);
  expect(await subscribe(publicKey, true)).toEqual({ endpoint: "https://push.example.com/new", p256dh: "p", auth: "a" });
  expect(kept.unsubscribe).toHaveBeenCalledTimes(1);
});

test("長さの違う鍵で取った購読は、取り直す", async () => {
  browser(Uint8Array.of(...key, 0));
  expect(await subscribe(publicKey, false)).toEqual({ endpoint: "https://push.example.com/new", p256dh: "p", auth: "a" });
});

test("断られたわけを、ほかの経路と同じに見分ける", async () => {
  const answers: [object, object][] = [
    [{ ok: false, status: 0, type: "opaqueredirect" }, { kind: "signInNeeded" }],
    [Response.json({ reason: "signIn" }, { status: 401 }), { kind: "signInNeeded" }],
    [Response.json({ reason: "register" }, { status: 403 }), { kind: "registrationNeeded" }],
    [Response.json({ reason: "misconfigured", problem: "p" }, { status: 503 }), { kind: "misconfigured", problem: "p" }],
    [Response.json({ reason: "pushOff" }, { status: 503 }), { kind: "off" }],
    [new Response("Method Not Allowed", { status: 405 }), { kind: "off" }],
    [Response.json({ reason: "pushServiceUnknown" }, { status: 400 }), { kind: "unknownService" }],
    [Response.json({ publicKey, settings: null }), { kind: "ok", publicKey, settings: null }],
  ];
  for (const [response, reply] of answers) {
    vi.stubGlobal("fetch", async () => response);
    expect(await requestPush("")).toEqual(reply);
  }
  for (const response of [Response.json({ reason: "sendFailed" }, { status: 502 }), Response.json({ publicKey: 1, settings: null })]) {
    vi.stubGlobal("fetch", async () => response);
    await expect(requestPush("")).rejects.toThrow();
  }
});
