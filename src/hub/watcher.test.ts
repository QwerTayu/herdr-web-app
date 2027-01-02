import { expect, test, vi } from "vitest";
import type { Env } from "./hub.ts";
import { Watcher } from "./watcher.ts";
import { sendPush } from "./push.ts";
import { withConnection } from "./watch.ts";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(ctx: unknown, env: unknown) {
      Object.assign(this, { ctx, env });
    }
  },
}));
vi.mock("./config.ts", () => ({ readConfig: () => ({ machines: new Map([["box", {}]]) }) }));
vi.mock("./push.ts", () => ({ vapid: async (key: unknown) => key, sendPush: vi.fn() }));
vi.mock("./watch.ts", async (importOriginal) => ({ ...(await importOriginal<typeof import("./watch.ts")>()), withConnection: vi.fn() }));

test("見回りを重ねず、保存後に有効な購読だけに上限内で送り、404 と 410 を外す", async () => {
  const records = new Map();
  const kv = { get: records.get.bind(records), put: records.set.bind(records), delete: records.delete.bind(records) };
  const subscribers = Array.from({ length: 60 }, (_, i) => ({ endpoint: String(i), blocked: true, done: false, since: { blocked: 0, done: 0 } }));
  const gate = { destinations: vi.fn(async () => subscribers), expiredPush: vi.fn() };
  const env = { GATE: { getByName: () => gate }, MESH: {}, VAPID_PRIVATE_KEY: "" };
  const watcher = new Watcher({ storage: { kv } } as unknown as DurableObjectState, env as unknown as Env);
  await watcher.poll();
  expect(gate.destinations).not.toHaveBeenCalled();
  env.VAPID_PRIVATE_KEY = "key";
  gate.destinations.mockResolvedValueOnce([]);
  await watcher.poll();
  expect(withConnection).not.toHaveBeenCalled();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const see = (state: string) => {
    const content = { kind: "terminal", address: "t1" };
    const root = { kind: "pane", id: "p", size: { weight: 1 }, hidden: false, name: null, content };
    const terminal = { address: "t1", cwd: "/work", state: "live", status: { state }, statusMs: 1, turn: 1, labels: {} };
    return { machine: "box", core: "core", terminals: [terminal], added: [], spaces: [{ id: "s", name: "", tabs: [{ id: "t", root }] }] };
  };
  vi.mocked(withConnection).mockResolvedValueOnce(see("working"));
  await watcher.poll();
  expect(sendPush).not.toHaveBeenCalled();
  vi.mocked(withConnection).mockClear();
  vi.mocked(withConnection).mockImplementationOnce(async () => {
    started.resolve();
    await release.promise;
    return see("blocked");
  });
  let kept: unknown;
  vi.mocked(sendPush).mockImplementation(async ({ endpoint }, _, message) => {
    kept = structuredClone(records.get("@memory"));
    expect(kept).toMatchObject({ seen: new Map([["core", { stamps: new Map([["t1", { status: "blocked" }]]) }]]) });
    expect(JSON.parse(message).body).toBe("Waiting for input");
    expect(endpoint).not.toBe("0");
    return endpoint === "1" ? 404 : endpoint === "2" ? 410 : 201;
  });
  const first = watcher.poll();
  await started.promise;
  gate.destinations.mockResolvedValueOnce(subscribers.slice(1));
  await watcher.poll();
  release.resolve();
  await first;
  expect(withConnection).toHaveBeenCalledTimes(1);
  expect(sendPush).toHaveBeenCalledTimes(45);
  expect(gate.expiredPush).toHaveBeenCalledWith(["1", "2"]);
  vi.mocked(withConnection).mockRejectedValueOnce(new Error());
  await watcher.poll();
  expect(records.get("@memory")).toEqual(kept);
  expect(sendPush).toHaveBeenCalledTimes(45);
});
