// マシンが 2 台以上のとき、上の space の一覧をマシンの見出しで分けることを、headless の Chrome で、偽の core につないで確かめる。
// 見出しは Herdr アプリと同じ行で、開け閉めと、そのマシンに space を作る「+」と、つながっているかの点がある。
// 本物の端末とアプリには触れない。環境変数 SHOTS_DIR があれば、一覧を PNG で残す。
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import puppeteer, { type Browser, type BrowserContext, type Page, type SerializedAXNode, type Viewport } from "puppeteer-core";
import { build } from "vite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { Terminal } from "../../src/protocol/index.ts";
import { type Attach, FakeExecs, FakeFiles, FakeLayout, FakeRuns, FakeSocket, terminal } from "../../src/web/test/fake-hub.ts";
import { type Bridge, builtPage, startBridge } from "./bridge.ts";
import { CHROME, DEVICES } from "./chrome.ts";
import { asleep, type Connect } from "./machines.ts";

const ROOT = join(import.meta.dirname, "../..");
/** ほかのテストが使う dist と分ける。 */
const BUILT = "dist/space-machines-test";
const SHOTS = process.env.SHOTS_DIR;

const block = (address: string) => ({ id: `p-${address}`, type: "block", content: { terminal: address } });
const space = (id: string, name: string, address: string, folder = `/home/me/${id}`) => ({
  id,
  name,
  folder,
  tabs: [{ id: `tb${id}`, name: "", root: { type: "row", children: [block(address)] } }],
});

/** マシン 1 台の偽の core。アプリは動いていないので、「+」はラベルを付けて端末を始める（`runs`）。 */
type Core = { silent: boolean; refuseHello: null; terminals: Terminal[]; files: FakeFiles; layout: FakeLayout; exec: FakeExecs; runs: FakeRuns };

const newCore = (terminals: Terminal[], layout: object): Core => {
  const core = { silent: false, refuseHello: null, terminals, files: new FakeFiles(), layout: new FakeLayout(), exec: new FakeExecs(), runs: new FakeRuns() };
  core.layout.write(layout);
  return core;
};

/** 設定で先に書いたマシン。名前のない space が 1 つで、最初の端末が家にいるので「~」と呼ばれる。タブの外に api がいる。 */
let server: Core;
/** 見出しの Personal の中に、`├─ ` の space が 2 つある。タブの外に loose がいる。 */
let box: Core;

function connectTo(core: () => Core, name: string): Connect {
  return (receive, closed) => {
    const socket = new FakeSocket(`ws://core/ws/${name}`, core());
    socket.addEventListener("message", (event) => receive(new Uint8Array((event as MessageEvent).data)));
    socket.addEventListener("close", () => closed(1011));
    socket.open();
    const answered = new Set<Attach>();
    return {
      write(bytes) {
        socket.send(bytes);
        for (const attach of socket.attaches) {
          if (answered.has(attach)) continue;
          answered.add(attach);
          attach.accept();
          socket.data(attach.channel, `${attach.terminal}$ `);
        }
      },
      end() {},
    };
  };
}

const until = <T>(read: () => T) => vi.waitUntil(read, { timeout: 10_000 });

describe.skipIf(!existsSync(CHROME))("マシンごとに分けた space の一覧", { timeout: 30_000 }, () => {
  /** server と box をつなぐ。 */
  let two: Bridge;
  /** box だけをつなぐ。 */
  let one: Bridge;
  /** いつも届かない away と、box をつなぐ。 */
  let away: Bridge;
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;
  let problems: string[];

  beforeAll(async () => {
    await build({ configFile: join(ROOT, "vite.config.ts"), root: join(ROOT, "src/web"), build: { outDir: join(ROOT, BUILT) }, logLevel: "warn" });
    const machines = { server: connectTo(() => server, "server"), box: connectTo(() => box, "box") };
    two = await startBridge(0, machines, () => builtPage(BUILT));
    one = await startBridge(0, { box: machines.box }, () => builtPage(BUILT));
    away = await startBridge(0, { away: asleep, box: machines.box }, () => builtPage(BUILT));
    browser = await puppeteer.launch({ executablePath: CHROME, headless: true });
    if (SHOTS) mkdirSync(SHOTS, { recursive: true });
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await two?.close();
    await one?.close();
    await away?.close();
  });

  beforeEach(() => {
    server = newCore([terminal("t1", { cwd: "/home/me" }), terminal("t2", { name: "api", cwd: "/home/me/api" })], {
      spaces: [space("home", "", "t1", "/home/me")],
    });
    box = newCore(
      [
        ...["t1", "t2", "t4", "t5"].map((address) => terminal(address)),
        terminal("t3", { status: { state: "blocked", msg: "", app: "claude" }, title: "web" }),
        terminal("t6", { name: "loose" }),
      ],
      {
        spaces: [
          space("docs", "docs", "t1"),
          space("personal", "Personal", "t2"),
          space("web", "├─ web", "t3"),
          space("notes", "├─ notes", "t4"),
          space("scratch", "scratch", "t5", "/home/me/tmp"),
        ],
      },
    );
    problems = [];
  });

  afterEach(async () => {
    await context.close();
    expect(problems).toEqual([]);
  });

  async function openList(bridge: Bridge, viewport: Viewport): Promise<void> {
    context = await browser.createBrowserContext();
    page = await context.newPage();
    page.setDefaultTimeout(10_000);
    page.on("pageerror", (error) => problems.push(String(error)));
    await page.setViewport(viewport);
    await page.goto(bridge.url);
    await page.locator('[data-space="scratch"]').wait();
  }

  const shot = async (name: string) => {
    if (SHOTS) await (await page.$("nav.list"))?.screenshot({ path: join(SHOTS, `spaces-${name}.png`) });
  };

  const SPACES = 'section[aria-label="Spaces"]';

  /**
   * 読み上げに渡る、上の一覧の木。見出しと、名前の付いたまとまりと、ボタンと、ボタンの外の絵の名前を、入れ子の深さだけ字下げして並べる。
   * 狭い画面では、「Spaces」の見出しは段に同じ名前が見えているので隠れる。
   * `interestingOnly` では、ボタンを包んだだけの見出し（マシンの見出し）が木から落ちるので、全部を見て役で選ぶ。
   */
  async function spoken(): Promise<string[]> {
    const root = await page.$(SPACES);
    if (!root) return [];
    const tree = await page.accessibility.snapshot({ root, interestingOnly: false });
    const lines: string[] = [];
    const walk = (node: SerializedAXNode, depth: number) => {
      const shown = ["region", "heading", "button", "image"].includes(node.role);
      if (shown && depth > 0) lines.push(`${"  ".repeat(depth - 1)}${node.role} ${node.name}`);
      // ボタンの中の絵（space の状態の印）は、ボタンの名前に入っている。
      if (node.role === "button") return;
      for (const child of node.children ?? []) walk(child, depth + (node.role === "region" ? 1 : 0));
    };
    if (tree) walk(tree, 0);
    return lines;
  }

  /** space の行の名前と、右に出る小さな字。閉じた見出しは数も。 */
  const rows = () =>
    page.$$eval(`${SPACES} .row[data-space]`, (list) =>
      list.map((row) => `${row.querySelector(".name")?.textContent}${row.querySelector(".count")?.textContent ?? ""} [${row.querySelector("small")?.textContent}]`),
    );

  /** マシンの見出しの、名前 | 開いているか | 「+」の名前 | 点が読み上げる様子と点の色 | 字で出る様子。 */
  const heads = () =>
    page.$$eval(`${SPACES} section[aria-label]`, (list) =>
      list.map((section) => {
        const fold = section.querySelector("h3 button");
        const dot = section.querySelector('[role="img"]:not(button *)');
        return [
          section.querySelector("h3")?.textContent,
          fold?.getAttribute("aria-expanded") === "true" ? "open" : "folded",
          section.querySelector("button[aria-label^='New space on']")?.getAttribute("aria-label") ?? "no +",
          `${dot?.getAttribute("aria-label")} ${dot && getComputedStyle(dot).backgroundColor}`,
          section.querySelector(".machine-state")?.textContent ?? "",
        ].join(" | ");
      }),
    );
  const GREEN = "rgb(13, 188, 121)";
  const DIM = "rgb(125, 133, 142)";
  const machine = (name: string) => `${SPACES} section[aria-label="${name}"]`;

  describe.each([
    ["PC", DEVICES.desktop, "wide"],
    ["iPhone", DEVICES.iphone, "iphone"],
  ])("%s の大きさ", (_where, viewport, name) => {
    const caption = name === "wide" ? ["heading Spaces"] : [];

    test("マシンごとの見出しの下に、そのマシンの space が設定の順に並ぶ。行の右には、マシンの名前でなくフォルダを出す", async () => {
      await openList(two, viewport);
      await until(async () => (await spoken()).includes("  button ├─ web Needs you"));
      expect(await spoken()).toEqual([
        ...caption,
        "region server",
        "  heading server",
        "  button server",
        "  button New space on server",
        "  image Connected",
        "  button ~ me",
        "region box",
        "  heading box",
        "  button box",
        "  button New space on box",
        "  image Connected",
        "  button docs",
        "  button Personal personal",
        "  button Personal group",
        "  button ├─ web Needs you",
        "  button ├─ notes",
        "  button scratch tmp",
      ]);
      expect(await heads()).toEqual([
        `server | open | New space on server | Connected ${GREEN} | `,
        `box | open | New space on box | Connected ${GREEN} | `,
      ]);
      await shot(`two-${name}`);
    });

    test("マシンが 1 台なら、見出しを出さず、今までどおりに並ぶ", async () => {
      await openList(one, viewport);
      await until(async () => (await spoken()).includes("button ├─ web Needs you"));
      expect(await spoken()).toEqual([
        ...caption,
        "button docs",
        "button Personal personal",
        "button Personal group",
        "button ├─ web Needs you",
        "button ├─ notes",
        "button scratch tmp",
      ]);
      await shot(`one-${name}`);
    });
  });

  test("グループの開け閉めと、開いている space の印は、そのマシンの中だけで変わる", async () => {
    await openList(two, DEVICES.desktop);
    await page.locator(`${SPACES} .fold`).click();
    await until(async () => (await rows()).length === 4);
    expect(await rows()).toEqual(["~ [me]", "docs []", "Personal(2) [personal]", "scratch [tmp]"]);

    await page.locator('[data-space="home"]').click();
    await until(async () => (await page.$$eval(`${SPACES} .row[aria-current="true"]`, (list) => list.length)) === 1);
    expect(await page.$$eval(`${SPACES} .row[aria-current="true"] .name`, (list) => list.map((name) => name.textContent))).toEqual(["~"]);
  });

  test("マシンの見出しを押すと、そのマシンの space だけを閉じ、読み込み直しても閉じたまま。矢印を押すと開く", async () => {
    await openList(two, DEVICES.desktop);
    await page.locator(`${machine("server")} h3 button`).click();
    await until(async () => (await rows()).length === 5);
    const boxOnly = ["docs []", "Personal [personal]", "├─ web []", "├─ notes []", "scratch [tmp]"];
    expect(await rows()).toEqual(boxOnly);
    expect(await heads()).toEqual([`server | folded | New space on server | Connected ${GREEN} | `, `box | open | New space on box | Connected ${GREEN} | `]);
    await shot("folded-wide");

    await page.reload();
    await page.locator('[data-space="scratch"]').wait();
    expect(await rows()).toEqual(boxOnly);
    expect((await heads())[0]).toBe(`server | folded | New space on server | Connected ${GREEN} | `);

    await page.locator(`${machine("server")} .chevron`).click();
    await until(async () => (await rows()).length === 6);
    expect((await rows())[0]).toBe("~ [me]");
    expect((await heads())[0]).toBe(`server | open | New space on server | Connected ${GREEN} | `);
  });

  test("見出しの「+」は、そのマシンに新しい space を作る。見出しは閉じない", async () => {
    await openList(two, DEVICES.desktop);
    await page.locator("::-p-aria(New space on server)").click();
    const [run] = await until(() => (server.runs.calls.length > 0 ? server.runs.calls : null));
    expect(Object.keys(run?.labels ?? {}).sort()).toEqual(["herdr.space", "herdr.tab"]);
    expect(box.runs.calls).toEqual([]);
    expect((await heads())[0]).toBe(`server | open | New space on server | Connected ${GREEN} | `);
    expect((await rows())[0]).toBe("~ [me]");
  });

  test("space のないマシンにも見出しを出し、その下の「New space there」で、そのマシンに space を作る", async () => {
    server.layout.write({ spaces: [] });
    await openList(two, DEVICES.desktop);
    await until(async () => (await spoken()).includes("  button New space there"));
    expect((await spoken()).slice(0, 8)).toEqual([
      "heading Spaces",
      "region server",
      "  heading server",
      "  button server",
      "  button New space on server",
      "  image Connected",
      "  button New space there",
      "region box",
    ]);
    await shot("empty-wide");
    await page.locator("::-p-aria(New space there)").click();
    await until(() => server.runs.calls.length === 1);
    expect(box.runs.calls).toEqual([]);
  });

  test("つながっていないマシンは、点を薄くして様子を字で出し、「+」と「New space there」を出さない", async () => {
    await openList(away, DEVICES.desktop);
    // 届かないマシンは、つなぎ直す間だけ「Connecting…」になる。どちらも同じ時の様子を見る。
    const seen = await until(async () => {
      const now = { heads: await heads(), spoken: await spoken() };
      return now.heads[0]?.endsWith("Disconnected") && now.spoken.includes("  image Disconnected") ? now : null;
    });
    expect(seen?.heads).toEqual([`away | open | no + | Disconnected ${DIM} | Disconnected`, `box | open | New space on box | Connected ${GREEN} | `]);
    expect(seen?.spoken.slice(0, 6)).toEqual(["heading Spaces", "region away", "  heading away", "  button away", "  image Disconnected", "region box"]);
    // 様子の字は、一覧のほかの部品の上に重ならない（ビューアーの「読んでいる」の .state と同じ名前で、一覧全体を覆ったことがある）。
    const onTop = await page.$$eval(`.list .bar h1, ${SPACES} h3 button, ${SPACES} button[aria-label^='New space on']`, (list) =>
      list.map((element) => {
        const { x, y, width, height } = element.getBoundingClientRect();
        const top = document.elementFromPoint(x + width / 2, y + height / 2);
        return `${element.getAttribute("aria-label") ?? element.textContent}: ${element.contains(top) ? "見える" : "隠れている"}`;
      }),
    );
    expect(onTop).toEqual(["Herdr: 見える", "away: 見える", "box: 見える", "New space on box: 見える"]);
    await shot("offline-wide");
  });

  test("iPhone: マシンの見出しと「+」は、space の行と同じく指で押せる大きさ", async () => {
    await openList(two, DEVICES.iphone);
    const sizes = await page.$eval(machine("server"), (section) => {
      const size = (selector: string) => {
        const { width, height } = section.querySelector(selector)?.getBoundingClientRect() ?? { width: 0, height: 0 };
        return { width, height };
      };
      return { row: size(".row").height, head: size("h3 button").height, add: size("button[aria-label^='New space on']") };
    });
    expect(sizes.row).toBe(44);
    expect(sizes.head).toBeGreaterThanOrEqual(sizes.row);
    expect(sizes.add.width).toBeGreaterThanOrEqual(sizes.row);
    expect(sizes.add.height).toBeGreaterThanOrEqual(sizes.row);
    await shot("two-iphone-heads");
  });

  test("PC では、見出しも上の部分と一緒に動く。一覧の終わりのマシンの見出しと、タブの外の端末は今までどおり", async () => {
    await openList(two, DEVICES.desktop);
    expect(await page.$$eval(".scroll.upper h3", (heads) => heads.map((head) => head.textContent))).toEqual(["server", "box"]);
    await page.locator('.machine[data-machine="server"] [data-address="t2"]').wait();
    expect(await page.$$eval(".machine > summary", (heads) => heads.map((head) => head.textContent))).toEqual(["serverConnected", "boxConnected"]);
    expect(await page.$$eval(".machine .row .name", (names) => names.map((name) => name.textContent))).toEqual(["api", "loose"]);
  });
});
