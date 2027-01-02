import { expect, test, vi } from "vitest";
import { registrationRoutes } from "./admit.ts";
import type { Env } from "./hub.ts";
import { sendPush } from "./push.ts";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));
vi.mock("./access.ts", () => ({ readSignIn: async () => ({ kind: "signedIn", subject: "me", until: Number.POSITIVE_INFINITY }) }));
vi.mock("./config.ts", () => ({ ConfigError: class extends Error {}, readGateConfig: () => ({ access: {} }) }));
vi.mock("./cookie.ts", async (importOriginal) => ({ ...(await importOriginal<typeof import("./cookie.ts")>()), readTokenHash: () => "hash" }));
vi.mock("./push.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./push.ts")>()),
  vapid: async () => ({ publicKey: "public" }),
  sendPush: vi.fn(),
}));

const to = { endpoint: "https://web.push.apple.com/x", blocked: true, done: false };
const gate = { ownerOf: async () => "me", subscription: async () => ({ to }), expiredPush: vi.fn() };
const env = { GATE: { getByName: () => gate }, WATCHER: {}, VAPID_PRIVATE_KEY: "key" };
async function post(path: string, over: object = {}) {
  const request = new Request(`https://hub.example.com${path}`, { method: "POST", headers: { Origin: "https://hub.example.com" }, body: "{}" });
  const response = await registrationRoutes.get(path)!(request, { ...env, ...over } as unknown as Env);
  return [response.status, await response.json()];
}

test("見回りの Durable Object が設定になければ、鍵があっても、使えないと答える", async () => {
  expect(await post("/api/push")).toEqual([200, { publicKey: "public", settings: { blocked: true, done: false } }]);
  expect(await post("/api/push", { WATCHER: undefined })).toEqual([503, { reason: "pushOff" }]);
});

test("テストの宛先がもうなければ、購読を消して、設定がないと答える", async () => {
  for (const status of [404, 410]) {
    vi.mocked(sendPush).mockResolvedValueOnce(status);
    expect(await post("/api/push/test")).toEqual([200, { publicKey: "public", settings: null }]);
    expect(gate.expiredPush).toHaveBeenLastCalledWith([to.endpoint]);
  }
  vi.mocked(sendPush).mockResolvedValueOnce(500);
  expect(await post("/api/push/test")).toEqual([502, { reason: "sendFailed" }]);
});
