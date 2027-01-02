import { afterEach, expect, test, vi } from "vitest";
import { savePush } from "./push.ts";

afterEach(() => void vi.unstubAllGlobals());

const key = Uint8Array.from({ length: 65 }, (_, i) => (i === 0 ? 4 : i));
const publicKey = btoa(String.fromCharCode(...key)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
const choices = { blocked: true, done: false };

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
  const endpoints: string[] = [];
  vi.stubGlobal("fetch", async (_: string, { body }: { body: string }) => {
    endpoints.push(JSON.parse(body).endpoint.split("/").pop());
    return Response.json({ publicKey, settings: choices });
  });
  return { kept, endpoints };
}

test("種類を変えるだけなら、今の購読のまま保存する", async () => {
  const { kept, endpoints } = browser(key);
  await savePush(publicKey, choices, false);
  expect(endpoints).toEqual(["old"]);
  expect(kept.unsubscribe).not.toHaveBeenCalled();
});

test("オンにし直すときは、残っている購読を捨てて取り直す", async () => {
  const { kept, endpoints } = browser(key);
  await savePush(publicKey, choices, true);
  expect(endpoints).toEqual(["new"]);
  expect(kept.unsubscribe).toHaveBeenCalledTimes(1);
});

test("長さの違う鍵で取った購読は、取り直す", async () => {
  const { endpoints } = browser(Uint8Array.of(...key, 0));
  await savePush(publicKey, choices, false);
  expect(endpoints).toEqual(["new"]);
});
