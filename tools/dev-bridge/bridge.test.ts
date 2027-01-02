import { get } from "node:http";
import { networkInterfaces } from "node:os";
import { afterAll, beforeAll, expect, test } from "vitest";
import { WebSocket } from "ws";
import { type Bridge, startBridge } from "./bridge.ts";
import { asleep, type Connect } from "./machines.ts";

// 本物の `hc connect` の代わりに、届いたものをそのまま返す。
const echo: Connect = (receive) => ({ write: receive, end() {} });

let bridge: Bridge;
let host: string;

beforeAll(async () => {
  bridge = await startBridge(0, { echo, asleep });
  host = new URL(bridge.url).host;
});

afterAll(() => bridge.close());

const status = (path: string, headers: Record<string, string> = {}) =>
  new Promise<number | undefined>((resolve, reject) => {
    get(bridge.url, { path, headers }, (response) => {
      response.resume();
      resolve(response.statusCode);
    }).on("error", reject);
  });

function connect(path: string, options: { origin?: string; headers?: Record<string, string> } = {}): WebSocket {
  return new WebSocket(`ws://${host}${path}`, { origin: `http://${host}`, ...options });
}

/** 開いたら "open"、断られたらその HTTP の答え。 */
const outcome = (socket: WebSocket) =>
  new Promise<string | number | undefined>((resolve) => {
    socket.on("open", () => {
      resolve("open");
      socket.close();
    });
    socket.on("unexpected-response", (_, response) => resolve(response.statusCode));
    socket.on("error", () => {});
  });

test("マシンの名前を返す", async () => {
  expect(await (await fetch(new URL("/api/machines", bridge.url))).json()).toEqual({ machines: ["echo", "asleep"] });
});

test("通知は、使えないと答える", async () => {
  const response = await fetch(new URL("/api/push", bridge.url), { method: "POST" });
  expect([response.status, await response.json()]).toEqual([503, { reason: "pushOff" }]);
});

test("ほかの名前で来たものには、何も返さない（DNS の付け替え）", async () => {
  expect(await status("/api/machines", { host: "evil.example.com" })).toBe(403);
  expect(await status("/", { host: "evil.example.com" })).toBe(403);
  expect(await status("/")).toBe(200);
});

test.each([
  ["同じページから", {}, "open"],
  ["ほかのサイトから", { origin: "http://evil.example.com" }, 403],
  ["ほかの名前で", { origin: "http://evil.example.com", headers: { host: "evil.example.com" } }, 403],
])("WebSocket を%s開く", async (_, options, expected) => {
  expect(await outcome(connect("/ws/echo", options))).toBe(expected);
});

test.each(["unknown", "constructor", "__proto__"])("設定にないマシン %s は断る", async (name) => {
  expect(await outcome(connect(`/ws/${name}`))).toBe(403);
});

// 断らずに例外を出すと、サーバーごと止まる。
test("読めないパスは断って、動き続ける", async () => {
  expect(await status("//")).toBe(400);
  for (const path of ["//", "/ws/%", "/ws/%ff"]) {
    expect(await outcome(connect(path))).toBe(400);
    expect(await outcome(connect(path, { origin: "http://evil.example.com" }))).toBe(403);
  }
  expect(await status("/")).toBe(200);
});

test("バイト列をそのまま両方向に渡す", async () => {
  const socket = connect("/ws/echo");
  const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
  const reply = new Promise<Buffer>((resolve) => socket.on("message", (data) => resolve(data as Buffer)));
  socket.on("open", () => socket.send(bytes));
  expect(Uint8Array.from(await reply)).toEqual(bytes);
  socket.close();
});

test("届かないマシンは、Hub と同じく 4003 で閉じる", async () => {
  const socket = connect("/ws/asleep");
  expect(await new Promise((resolve) => socket.on("close", resolve))).toBe(4003);
});

test("ほかのマシンからは届かない", async () => {
  const address = Object.values(networkInterfaces())
    .flat()
    .find((face) => face && !face.internal && face.family === "IPv4")?.address;
  if (!address) return;
  await expect(fetch(`http://${address}:${new URL(bridge.url).port}/api/machines`)).rejects.toThrow();
});
