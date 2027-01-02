import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { DisconnectedError, type HcConnection, type Terminal } from "../protocol/index.ts";
import { Gate } from "./gate.ts";
import type { Env } from "./hub.ts";
import { sendPush } from "./push.ts";
import { withConnection } from "./watch.ts";
import { Watcher } from "./watcher.ts";

// 本物の Gate と Watcher をつなぎ、マシンとプッシュサービスだけを代わりにして、何分かの見回りを通す。

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(ctx: unknown, env: unknown) {
      Object.assign(this, { ctx, env });
    }
  },
}));
vi.mock("./config.ts", () => ({
  readConfig: () => ({ machines: new Map(["mac", "server", "mac2"].map((name) => [name, { name }])) }),
  readGateConfig: () => ({}),
}));
vi.mock("./push.ts", async (importOriginal) => {
  const { vapid } = await importOriginal<typeof import("./push.ts")>();
  return { vapid: (key: unknown, warn: () => void) => (key === "key" ? key : vapid(key, warn)), sendPush: vi.fn() };
});
vi.mock("./ssh.ts", () => ({ prepareHcConnect: async ({ machine }: { machine: { name: string } }) => machine.name }));
vi.mock("./watch.ts", async (importOriginal) => ({ ...(await importOriginal<typeof import("./watch.ts")>()), withConnection: vi.fn() }));

const terminal = (address: string, state: string | null, over: Partial<Terminal> = {}): Terminal => ({
  address,
  name: null,
  title: "",
  cwd: "/work/project",
  argv: [],
  foreground: null,
  state: "live",
  status: state === null ? null : { state, msg: "", app: null },
  statusMs: 1,
  turn: 1,
  parent: null,
  labels: {},
  cols: 80,
  rows: 24,
  ...over,
});
/** `places` は、space の名前と、そのタブにある端末。 */
const layout = (places: Record<string, string[]>) => ({
  spaces: Object.entries(places).map(([name, addresses]) => ({
    id: name,
    name,
    folder: "",
    tabs: addresses.map((address) => ({ id: `${name}-${address}`, name: "", root: { id: address, type: "block", content: { terminal: address } } })),
  })),
});

type Box = { terminals: Terminal[]; layout: unknown; error: Error | null };
let boxes: { mac: Box; server: Box; mac2: Box };
let now: number;
let db: DatabaseSync;
let gate: Gate;
let env: Env;
let watcher: Watcher;

beforeEach(() => {
  now = 1_000_000;
  vi.useFakeTimers({ now, toFake: ["Date"] });
  boxes = {
    mac: { terminals: [terminal("t1", "working")], layout: layout({ web: ["t1"] }), error: null },
    server: { terminals: [], layout: layout({}), error: null },
    mac2: { terminals: [], layout: layout({}), error: null },
  };
  vi.mocked(sendPush).mockReset().mockResolvedValue(201);
  vi.mocked(withConnection)
    .mockReset()
    .mockImplementation(async (prepare, read) => {
      const name = (await prepare()) as unknown as keyof typeof boxes;
      const { terminals, layout, error } = boxes[name];
      if (error) throw error;
      return read({
        hello: { core: { id: `core-${name}`, name }, version: "", features: [] },
        listTerminals: async () => terminals,
        listMachines: async () => (name !== "server" ? [{ name: "srv", core: { id: "core-server", name: "server" } }] : []),
        getDocument: async () => ({ version: 1, value: layout }),
      } as unknown as HcConnection);
    });
  db = new DatabaseSync(":memory:");
  const sql = {
    exec(query: string, ...values: (string | number | null)[]) {
      if (query.includes("CREATE TABLE")) db.exec(query);
      const rows = query.includes("CREATE TABLE") ? [] : db.prepare(query).all(...values);
      return { toArray: () => rows, one: () => rows[0] };
    },
  };
  gate = new Gate({ storage: { sql } } as unknown as DurableObjectState, {} as Env);
  const kept = new Map();
  const kv = { get: kept.get.bind(kept), put: kept.set.bind(kept), delete: kept.delete.bind(kept) };
  env = { GATE: { getByName: () => gate }, MESH: {}, VAPID_PRIVATE_KEY: "key" } as unknown as Env;
  watcher = new Watcher({ storage: { kv } } as unknown as DurableObjectState, env);
});
afterEach(() => {
  db.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** 1 分たって、見回る。 */
async function poll() {
  now += 60_000;
  vi.setSystemTime(now);
  await watcher.poll();
}
/** 前の見回りから 30 秒たって、そのブラウザの設定を保存する。 */
function choose(browser: string, blocked: boolean, done: boolean, endpoint = `https://push/${browser}`) {
  vi.setSystemTime(now + 30_000);
  db.prepare("INSERT OR IGNORE INTO registrations (token_hash,subject,expires_at,id) VALUES (?,'me',?,?)").run(browser, now + 1e9, browser);
  gate.subscription(browser, "me", { endpoint, p256dh: "", auth: "", origin: "", blocked, done });
}
/** 前に聞いてから送った通知。 */
function sent() {
  const calls = vi.mocked(sendPush).mock.calls.map(([to, , message]) => {
    const { machine, address, title, body } = JSON.parse(message);
    return [to.endpoint.split("/").pop(), `${machine} ${address}`, title, body];
  });
  vi.mocked(sendPush).mockClear();
  return calls;
}
const WAITING = ["mac t1", "web", "Waiting for input"];
const FINISHED = ["mac t1", "web", "Finished"];
const mac = (state: string, over: Partial<Terminal> = {}) => {
  boxes.mac.terminals = [terminal("t1", state, over)];
};

test("初めの見回りは覚えるだけで、次から変わったものを知らせる", async () => {
  mac("blocked");
  choose("phone", true, false);
  await poll();
  expect(sent()).toEqual([]);
  mac("blocked", { turn: 2 });
  await poll();
  expect(sent()).toEqual([["phone", ...WAITING]]);
  await poll();
  expect(sent()).toEqual([]);
});

test("あとからオンにしたブラウザには、オンにする前から待っている端末を知らせない", async () => {
  choose("phone", true, false);
  await poll();
  mac("blocked");
  choose("tablet", true, false);
  await poll();
  expect(sent()).toEqual([["phone", ...WAITING]]);
  mac("blocked", { turn: 2 });
  await poll();
  expect(sent()).toEqual([
    ["phone", ...WAITING],
    ["tablet", ...WAITING],
  ]);
});

test("マシンに届かない間にオンにしたブラウザにも、前から待っている端末を知らせない", async () => {
  choose("phone", true, false);
  await poll();
  mac("blocked");
  boxes.mac.error = new Error();
  for (let i = 0; i < 5; i++) await poll();
  choose("tablet", true, false);
  await poll();
  boxes.mac.error = null;
  await poll();
  expect(sent()).toEqual([["phone", ...WAITING]]);
});

test("購読がなくなってオンにし直したブラウザに、その前から待っている端末を知らせない", async () => {
  choose("phone", true, false);
  await poll();
  boxes.mac.error = new Error();
  mac("blocked");
  await poll();
  choose("phone", true, false, "https://push/renewed");
  boxes.mac.error = null;
  await poll();
  expect(sent()).toEqual([]);
  mac("blocked", { turn: 2 });
  await poll();
  expect(sent()).toEqual([["renewed", ...WAITING]]);
});

test("完了をあとからオンにしても、前に終えた端末は知らせず、入力待ちの知らせは途切れない", async () => {
  choose("phone", true, false);
  await poll();
  mac("done", { turn: 2 });
  choose("phone", true, true);
  await poll();
  expect(sent()).toEqual([]);
  mac("blocked", { turn: 2 });
  choose("phone", true, false);
  await poll();
  expect(sent()).toEqual([["phone", ...WAITING]]);
  choose("phone", true, true);
  await poll();
  mac("done", { turn: 3 });
  await poll();
  expect(sent()).toEqual([["phone", ...FINISHED]]);
});

test("どのブラウザも両方をオフにしたら、マシンにつながない。またオンにしても、その間のことは知らせない", async () => {
  choose("phone", true, false);
  await poll();
  choose("phone", false, false);
  vi.mocked(withConnection).mockClear();
  await poll();
  expect(withConnection).not.toHaveBeenCalled();
  mac("blocked");
  choose("phone", true, false);
  await poll();
  expect(withConnection).toHaveBeenCalledTimes(3);
  expect(sent()).toEqual([]);
});

test("アプリがまだ拾っていない、ラベルだけでタブに入る端末も知らせる", async () => {
  choose("phone", true, false);
  await poll();
  const labels = { "herdr.space": "web", "herdr.tab": "new" };
  boxes.mac.terminals.push(terminal("t2", "blocked", { labels }), terminal("t3", "blocked"));
  await poll();
  expect(sent()).toEqual([["phone", "mac t2", "web", "Waiting for input"]]);
});

test("アプリで閉じたタブの端末は、ラベルを付けたまま動いていても、知らせない", async () => {
  const labels = { "herdr.space": "web", "herdr.tab": "web-t2" };
  const put = (state: string, statusMs: number) => {
    boxes.mac.terminals = [terminal("t1", "working"), terminal("t2", state, { labels, statusMs })];
  };
  boxes.mac.layout = layout({ web: ["t1", "t2"] });
  put("working", 1);
  choose("phone", true, false);
  await poll();
  boxes.mac.layout = layout({ web: ["t1"] });
  for (let i = 2; i < 6; i += 2) {
    put("working", i);
    await poll();
    put("blocked", i + 1);
    await poll();
  }
  expect(sent()).toEqual([]);
});

test("届かないマシンのわけを、変わったときだけログに出し、ほかのマシンのことは知らせる", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  choose("phone", true, false);
  await poll();
  boxes.server.error = new DisconnectedError("Can't reach the machine");
  mac("blocked");
  await poll();
  await poll();
  expect(sent()).toEqual([["phone", ...WAITING]]);
  boxes.server.error = new TypeError("secret 192.0.2.1");
  await poll();
  boxes.server.error = null;
  await poll();
  boxes.server.error = new DisconnectedError("Can't reach the machine");
  await poll();
  expect(warn.mock.calls.flat()).toEqual([
    "Can't watch server: Can't reach the machine",
    "Can't watch server: TypeError",
    "Can't watch server: Can't reach the machine",
  ]);
});

test("通知の鍵を読めないことを、毎分はログに出さない", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const keep = (key: string) => Object.assign(env, { VAPID_PRIVATE_KEY: key });
  for (const key of ["{", "{", "key", "{", "{"]) {
    keep(key);
    await poll();
  }
  expect(warn).toHaveBeenCalledTimes(2);
});

test("人が付けた space の名前は、/ で始まっていても、そのまま出す。エラーで止まった端末は、そう書く", async () => {
  boxes.mac.layout = layout({ "/api/v1": ["t1"] });
  choose("phone", true, false);
  await poll();
  mac("error");
  await poll();
  expect(sent()).toEqual([["phone", "mac t1", "/api/v1", "Stopped with an error"]]);
});

describe("Mac の space に置いた、サーバーの端末", () => {
  /** サーバーの t7 の状態。Mac からは `srv/t7` に見える。 */
  const server = (state: string | null, over: Partial<Terminal> = {}) => {
    boxes.server.terminals = [terminal("t7", state, over), terminal("t8", state, over)];
    boxes.mac.terminals = [terminal("t1", "working"), terminal("srv/t7", state, over), terminal("srv/t8", state, over)];
  };
  beforeEach(async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    boxes.mac.layout = layout({ web: ["t1"], remote: ["srv/t7"] });
    server("working");
    choose("phone", true, false);
    await poll();
  });

  test("Mac が起きていれば、Mac の端末として 1 度だけ知らせる", async () => {
    server("blocked");
    await poll();
    await poll();
    expect(sent()).toEqual([["phone", "mac srv/t7", "remote", "Waiting for input"]]);
  });

  test("Mac が眠っていれば、サーバーの端末として知らせ、Mac が起きても同じことは知らせない", async () => {
    boxes.mac.error = new DisconnectedError("Can't reach the machine");
    await poll();
    server("blocked", { statusMs: 2 });
    await poll();
    await poll();
    expect(sent()).toEqual([["phone", "server t7", "remote", "Waiting for input"]]);
    boxes.mac.error = null;
    await poll();
    expect(sent()).toEqual([]);
    server("blocked", { statusMs: 3, turn: 2 });
    await poll();
    expect(sent()).toEqual([["phone", "mac srv/t7", "remote", "Waiting for input"]]);
  });

  const sleep = () => {
    boxes.mac.error = new DisconnectedError("Can't reach the machine");
  };
  /** Mac とサーバーの間が切れて、Mac の一覧からサーバーの端末が消える。 */
  const cut = () => {
    boxes.mac.terminals = [terminal("t1", "working")];
  };
  const FROM_SERVER = ["phone", "server t7", "remote", "Waiting for input"];

  test("眠る前にエージェントがいなくても、眠ったあとに始めたものを知らせる", async () => {
    server(null);
    await poll();
    sleep();
    server("working", { statusMs: 2 });
    await poll();
    server("blocked", { statusMs: 3 });
    await poll();
    expect(sent()).toEqual([FROM_SERVER]);
  });

  test("眠る前の最後の見回りで、Mac とサーバーの間が切れていても、知らせる", async () => {
    cut();
    await poll();
    sleep();
    server("blocked", { statusMs: 2 });
    await poll();
    expect(sent()).toEqual([FROM_SERVER]);
  });

  test("Mac とサーバーの間が切れている間も 1 度だけ知らせ、戻っても、同じことは知らせない", async () => {
    server("blocked", { statusMs: 2 });
    cut();
    await poll();
    await poll();
    expect(sent()).toEqual([FROM_SERVER]);
    server("blocked", { statusMs: 2 });
    await poll();
    expect(sent()).toEqual([]);
  });

  test("Mac が起きて、まだサーバーとつながっていなくても、知らせたことをもう一度知らせない", async () => {
    sleep();
    server("blocked", { statusMs: 2 });
    await poll();
    expect(sent()).toEqual([FROM_SERVER]);
    boxes.mac.error = null;
    cut();
    await poll();
    server("blocked", { statusMs: 2 });
    await poll();
    expect(sent()).toEqual([]);
  });

  test("Hub からサーバーに届かなくても、Mac から見えていれば知らせる", async () => {
    boxes.server.error = new DisconnectedError("Can't reach the machine");
    server("blocked", { statusMs: 2 });
    await poll();
    boxes.server.error = null;
    await poll();
    expect(sent()).toEqual([["phone", "mac srv/t7", "remote", "Waiting for input"]]);
  });

  test("サーバーの space にも置いてあっても 1 度だけ知らせ、Mac が起きても、同じことは知らせない", async () => {
    boxes.server.layout = layout({ home: ["t7"] });
    server("blocked", { statusMs: 2 });
    await poll();
    expect(sent()).toHaveLength(1);
    sleep();
    server("blocked", { statusMs: 3 });
    await poll();
    expect(sent()).toEqual([["phone", "server t7", "home", "Waiting for input"]]);
    boxes.mac.error = null;
    await poll();
    expect(sent()).toEqual([]);
  });

  test("眠っている別の Mac の space にも置いてあっても、1 度だけ知らせる", async () => {
    boxes.mac2.layout = layout({ other: ["srv/t7"] });
    boxes.mac2.terminals = boxes.mac.terminals;
    await poll();
    boxes.mac2.error = new DisconnectedError("Can't reach the machine");
    server("blocked", { statusMs: 2 });
    await poll();
    boxes.mac2.error = null;
    boxes.mac2.terminals = boxes.mac.terminals;
    await poll();
    expect(sent()).toEqual([["phone", "mac srv/t7", "remote", "Waiting for input"]]);
  });

  test("眠る前に Mac の space から外した端末は知らせない", async () => {
    boxes.mac.layout = layout({ web: ["t1"] });
    await poll();
    boxes.mac.error = new DisconnectedError("Can't reach the machine");
    server("blocked");
    await poll();
    expect(sent()).toEqual([]);
  });
});
