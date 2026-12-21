// 名前でグループに分けた space の一覧を、headless の Chrome で、偽の core につないで確かめる。本物の端末には触れない。
import { existsSync } from "node:fs";
import { join } from "node:path";
import puppeteer, { type Browser, type BrowserContext, type Page, type Viewport } from "puppeteer-core";
import { build } from "vite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { type Attach, FakeExecs, FakeFiles, FakeLayout, FakeSocket, terminal } from "../../src/web/test/fake-hub.ts";
import { type Bridge, builtPage, startBridge } from "./bridge.ts";
import { CHROME, DEVICES } from "./chrome.ts";
import type { Connect } from "./machines.ts";

const ROOT = join(import.meta.dirname, "../..");
/** dist/web と、ほかのテストの出し先とは別にする。 */
const BUILT = "dist/space-groups-test";

const block = (address: string) => ({ id: `p-${address}`, type: "block", content: { terminal: address } });
const space = (id: string, name: string, address: string) => ({
  id,
  name,
  folder: `/home/me/${id}`,
  tabs: [{ id: `tb${id}`, name: "dev", root: { type: "row", children: [block(address)] } }],
});
/** 見出しが 3 つ。まん中の Personal だけ、中に `├─ ` の space がある。 */
const LAYOUT = {
  spaces: [
    space("docs", "Documents", "t1"),
    space("personal", "Personal", "t2"),
    space("web", "├─ web", "t3"),
    space("notes", "├─ notes", "t4"),
    space("scratch", "scratch", "t5"),
  ],
};

const core = {
  silent: false,
  refuseHello: null,
  terminals: ["t1", "t2", "t3", "t4", "t5"].map((address) => terminal(address, { title: address })),
  files: new FakeFiles(),
  layout: new FakeLayout(),
  exec: new FakeExecs(),
};

const box: Connect = (receive, closed) => {
  const socket = new FakeSocket("ws://core/ws/box", core);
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

const until = <T>(read: () => T) => vi.waitUntil(read, { timeout: 10_000 });

describe.skipIf(!existsSync(CHROME))("名前で分けた space のグループ", { timeout: 30_000 }, () => {
  let bridge: Bridge;
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;
  let problems: string[];

  beforeAll(async () => {
    await build({ configFile: join(ROOT, "vite.config.ts"), root: join(ROOT, "src/web"), build: { outDir: join(ROOT, BUILT) }, logLevel: "warn" });
    bridge = await startBridge(0, { box }, () => builtPage(BUILT));
    browser = await puppeteer.launch({ executablePath: CHROME, headless: true });
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await bridge?.close();
  });

  beforeEach(() => {
    core.layout.write(LAYOUT);
    core.exec = new FakeExecs();
    problems = [];
  });

  afterEach(async () => {
    await context.close();
    expect(problems).toEqual([]);
  });

  async function openPage(viewport: Viewport): Promise<void> {
    context = await browser.createBrowserContext();
    page = await context.newPage();
    page.setDefaultTimeout(10_000);
    page.on("pageerror", (error) => problems.push(String(error)));
    await page.setViewport(viewport);
    await page.goto(bridge.url);
    await until(async () => (await names()).length > 0);
  }

  const SPACES = 'section[aria-label="Spaces"]';
  /** 一覧に出ている space。字下げしたものは頭に「> 」、閉じた見出しは名前の後ろに数が付く。 */
  const names = () =>
    page.$$eval(`${SPACES} .row`, (rows) =>
      rows.map((row) => {
        const indented = Number.parseFloat(getComputedStyle(row).paddingLeft) > 8.5;
        return `${indented ? "> " : ""}${row.querySelector(".name")?.textContent ?? ""}${row.querySelector(".count")?.textContent ?? ""}`;
      }),
    );
  /** 開け閉めの矢印。どの見出しのもので、開いているか。 */
  const arrows = () =>
    page.$$eval(`${SPACES} .fold`, (list) => list.map((fold) => `${fold.getAttribute("aria-label")} ${fold.getAttribute("aria-expanded")}`));

  const fold = () => page.locator(`${SPACES} .fold`).click();

  describe.each([
    ["PC", DEVICES.desktop],
    ["iPhone", DEVICES.iphone],
  ])("%s の大きさ", (_where, viewport) => {
    test("「├─ 」の space は字下げして並び、中に space がある見出しだけに矢印が出る", async () => {
      await openPage(viewport);
      expect(await names()).toEqual(["Documents", "Personal", "> ├─ web", "> ├─ notes", "scratch"]);
      expect(await arrows()).toEqual(["Personal group true"]);
    });

    test("閉じると中が隠れて数が出る。開くと戻る", async () => {
      await openPage(viewport);
      await fold();
      await until(async () => (await names()).length === 3);
      expect(await names()).toEqual(["Documents", "Personal(2)", "scratch"]);
      expect(await arrows()).toEqual(["Personal group false"]);
      await fold();
      await until(async () => (await names()).length === 5);
      expect(await names()).toEqual(["Documents", "Personal", "> ├─ web", "> ├─ notes", "scratch"]);
    });

    test("閉じたことは、読み込み直しても覚えている", async () => {
      await openPage(viewport);
      await fold();
      await until(async () => (await names()).length === 3);
      await page.reload();
      await until(async () => (await names()).length > 0);
      expect(await names()).toEqual(["Documents", "Personal(2)", "scratch"]);
    });
  });

  test("閉じても、いま開いている space は隠さない", async () => {
    await openPage(DEVICES.desktop);
    await page.locator('[data-space="web"]').click();
    await until(async () => (await page.$$eval(`${SPACES} .row[aria-current="true"]`, (rows) => rows.length)) === 1);
    await fold();
    await until(async () => (await names()).length === 4);
    expect(await names()).toEqual(["Documents", "Personal(2)", "> ├─ web", "scratch"]);
  });

  test("「├─ 」を使わない並びは、今までどおり平らに見える", async () => {
    core.layout.write({ spaces: [space("docs", "Documents", "t1"), space("scratch", "scratch", "t5")] });
    await openPage(DEVICES.desktop);
    expect(await names()).toEqual(["Documents", "scratch"]);
    expect(await arrows()).toEqual([]);
  });

  describe("worktree の space", () => {
    /** 画面の写しのとおり。gm-2123 は group-manager-2 の worktree で、アプリが元のすぐ後ろに並べている。 */
    const WITH_WORKTREE = {
      spaces: [
        space("nutmeg", "NUTMEG", "t1"),
        space("gm", "├─ group-manager-2", "t2"),
        { ...space("gm-2123", "gm-2123", "t3"), folder: "/home/me/.herdr/worktrees/gm/gm-2123" },
        space("slide", "├─ gm-intro-slide", "t4"),
        space("blog", "blog-63", "t5"),
      ],
    };
    type Repos = Record<string, { top: string; common: string } | null>;
    /** フォルダごとの git の答え。blog はリポジトリでない。 */
    const REPOS: Repos = {
      "/home/me/nutmeg": null,
      "/home/me/gm": { top: "/home/me/gm", common: "/home/me/gm/.git" },
      "/home/me/.herdr/worktrees/gm/gm-2123": { top: "/home/me/.herdr/worktrees/gm/gm-2123", common: "/home/me/gm/.git" },
      "/home/me/slide": { top: "/home/me/slide", common: "/home/me/slide/.git" },
      "/home/me/blog": null,
    };

    /** `repos` に載っていないフォルダでは、git を始められずに断る。 */
    const gitOf =
      (repos: Repos): typeof core.exec.answer =>
      ({ argv, cwd = "" }) => {
        const repo = repos[cwd];
        if (repo === undefined || argv[0] !== "git") return { refuse: "spawn_failed" };
        if (!repo) return { code: 128, stderr: "fatal: not a git repository (or any of the parent directories): .git\n" };
        return { code: 0, stdout: `${argv.includes("--show-toplevel") ? repo.top : repo.common}\n` };
      };

    beforeEach(() => {
      core.layout.write(WITH_WORKTREE);
      core.exec.answer = gitOf(REPOS);
    });

    /** 字下げの段の数だけ「>」、ブランチの絵なら「wt:」、青い見出しなら「[青]」。 */
    const rows = () =>
      page.$$eval(`${SPACES} .row`, (list) =>
        list.map((row) => {
          const depth = Math.round((Number.parseFloat(getComputedStyle(row).paddingLeft) - 8) / 16);
          const avatar = row.querySelector(".avatar");
          const mark = avatar?.classList.contains("worktree") && avatar.querySelector("svg") ? "wt:" : "";
          const blue = avatar && getComputedStyle(avatar).backgroundColor === "rgb(0, 120, 212)" ? " [青]" : "";
          return `${depth > 0 ? `${">".repeat(depth)} ` : ""}${mark}${row.querySelector(".name")?.textContent ?? ""}${blue}`;
        }),
      );
    const EXPECTED = ["NUTMEG [青]", "> ├─ group-manager-2", ">> wt:gm-2123", "> ├─ gm-intro-slide", "blog-63"];

    test("worktree は見出しにならず、元のチェックアウトの 1 段下にブランチの絵で出る。中に space がある見出しは青い", async () => {
      await openPage(DEVICES.desktop);
      await until(async () => (await rows()).join() === EXPECTED.join());
      expect(await arrows()).toEqual(["NUTMEG group true"]);
    });

    test("フォルダを消した space は、見出しにならずに上のグループの中に出る。git には 1 度だけ聞く", async () => {
      // core は、消したフォルダでは git を始められずに断る（REPOS に載っていないフォルダ）。
      const gone = "/home/me/.herdr/worktrees/gm/old-fix";
      const [nutmeg, gm, , slide, blog] = WITH_WORKTREE.spaces;
      core.layout.write({ spaces: [nutmeg, gm, { ...space("old", "old-fix", "t3"), folder: gone }, slide, blog] });
      await openPage(DEVICES.desktop);
      const expected = ["NUTMEG [青]", "> ├─ group-manager-2", "> old-fix", "> ├─ gm-intro-slide", "blog-63"];
      await until(async () => (await rows()).join() === expected.join());
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(core.exec.calls.filter(({ cwd }) => cwd === gone)).toHaveLength(2);
      expect(await rows()).toEqual(expected);
    });

    test("読み込み直すと、git に聞き直す前から、覚えた分け方で出る", async () => {
      await openPage(DEVICES.desktop);
      await until(async () => (await rows()).join() === EXPECTED.join());
      core.exec.answer = () => "hold";
      await page.reload();
      await until(async () => (await names()).length > 0);
      expect(await rows()).toEqual(EXPECTED);
      core.exec.release();
    });

    describe("space がたくさんあるとき", () => {
      // 本物の core は、machine.exec を同時に 16 までしか動かさず、超えた分を kind が "unavailable" の断りで返す。
      // 一覧は 1 つのフォルダに git を 2 回動かすので、9 つ目のフォルダから断られうる。
      const apps = Array.from({ length: 12 }, (_, i) => ({ name: `app${i}`, main: `/home/me/app${i}`, fix: `/home/me/.herdr/worktrees/app${i}/fix` }));
      const MANY = {
        spaces: [
          space("work", "Work", "t1"),
          ...apps.flatMap(({ name, fix }, i) => [
            space(name, `├─ ${name}`, `t${(i % 5) + 1}`),
            { ...space(`${name}-fix`, `${name}-fix`, `t${(i % 5) + 1}`), folder: fix },
          ]),
        ],
      };
      const MANY_REPOS: Repos = {
        "/home/me/work": null,
        ...Object.fromEntries(
          apps.flatMap(({ main, fix }) => [
            [main, { top: main, common: `${main}/.git` }],
            [fix, { top: fix, common: `${main}/.git` }],
          ]),
        ),
      };
      const MANY_EXPECTED = ["Work [青]", ...apps.flatMap(({ name }) => [`> ├─ ${name}`, `>> wt:${name}-fix`])];

      beforeEach(() => {
        core.layout.write(MANY);
        core.exec.answer = gitOf(MANY_REPOS);
        core.exec.ms = 20;
      });

      test("worktree はみな、元のチェックアウトの 1 段下に出る。core に同時に頼む exec は 4 つまで", async () => {
        core.exec.limit = 16;
        await openPage(DEVICES.desktop);
        await until(async () => (await rows()).join() === MANY_EXPECTED.join());
        expect(core.exec.most).toBeLessThanOrEqual(4);
      });

      test("core がほかの exec で手いっぱいで断っても、空くのを待って聞き直し、worktree はみな元のチェックアウトの 1 段下に出る", async () => {
        // ほかのページやアプリが動かしていて、この一覧には 2 つしか空いていない。
        core.exec.limit = 2;
        await openPage(DEVICES.desktop);
        await until(async () => (await rows()).join() === MANY_EXPECTED.join());
        // 断られたものを聞き直したので、フォルダの数の 2 倍より多く頼んでいる。
        expect(core.exec.calls.length).toBeGreaterThan(2 * (1 + apps.length * 2));
      });
    });
  });
});
