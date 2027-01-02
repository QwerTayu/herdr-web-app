// 公開するものと同じ画面を headless の Chrome で開き、手元の herdr-core の使い捨ての端末で操作する確かめ。
// `npm run test:browser` で動かす。仕事で使っている端末には触れない（test-terminal.ts の見張り）。
// 画面の写しには、ほかの端末の題が写る。引数に渡したフォルダにだけ置き、git に入れない。
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import puppeteer, { type Page, type Viewport } from "puppeteer-core";
import { type Call, readAbsolutePath, run as runMachine, stampOf } from "../../src/protocol/index.ts";
import { builtPage, startBridge } from "./bridge.ts";
import { CHROME, DEVICES, dropFiles, FAKE_KEYBOARD, keyboardView } from "./chrome.ts";
import { asleep, type Connect, coreIsRunning } from "./machines.ts";
import { makePng, noise, PDF } from "./sample-files.ts";
import { guarded, listTerminals, TestTerminal } from "./test-terminal.ts";

if (!coreIsRunning()) throw new Error("herdr-core isn't running. Start it and try again.");

const [shots, only] = process.argv.slice(2);
if (shots) mkdirSync(shots, { recursive: true });
/** 端末を始めるフォルダ。git に入らない。 */
const cwd = join(import.meta.dirname, "../../dist/browser-test");
mkdirSync(cwd, { recursive: true });
// 横 200 文字を超える色付きの行を 9000 行。256 KiB の CREDIT を何度も使い切る。
writeFileSync(
  join(cwd, "big.sh"),
  `perl -e 'for $i (1..9000) { printf "\\033[38;5;%dm%s\\033[0m\\n", $i % 256, "x" x 220 } print "BIG-" . "END\\n"'\n`,
);

// 実際には実行せず、テスト用の 2 ファイルについて許す呼び出しだけを記録する。
const checks: string[] = [];
const record: Call = async (_method, params) => {
  checks.push(JSON.stringify(params));
  return { code: 0, stdout: btoa("1"), stderr: "", timed_out: false, truncated: false };
};
for (const name of ["big.sh", "absent.png"]) {
  const path = readAbsolutePath(join(cwd, name));
  assert.ok(path);
  await stampOf(record, { path, on: null });
}
await runMachine(record, null, ["uname", "-s"]);

const violations: string[] = [];
/** core から画面に届いたバイト数。 */
let received = 0;
const local: Connect = (receive, closed) => {
  const connect = guarded(terminal.address, (what) => violations.push(what), checks);
  return connect((bytes) => {
    received += bytes.length;
    receive(bytes);
  }, closed);
};
const bridge = await startBridge(0, { local, asleep }, () => builtPage());
const { origin } = new URL(bridge.url);
const browser = await puppeteer.launch({ executablePath: CHROME, headless: true });
const others = listTerminals();
const terminal = new TestTerminal(cwd);
/** 端末のそばに置いたファイル。 */
const placed: string[] = [];
/** 誰も見ていないときの大きさ。 */
const unseen = terminal.size();
console.log(`使い捨ての端末 ${terminal.address}`);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.once(signal, () => {
    terminal.remove();
    process.exit(1);
  });
}

const ROW = `.machine[data-machine="local"] [data-address="${terminal.address}"]`;
let page: Page;

/** 並びを読むまでは、端末の画面がないので、空。 */
async function screenText(): Promise<string> {
  const [text = ""] = await page.$$eval(".xterm-rows", (screens) =>
    screens.map((rows) => Array.from((rows as unknown as { children: Iterable<{ textContent: string }> }).children, (row) => row.textContent.trimEnd()).join("\n")),
  );
  return text;
}

async function until<T>(what: string, read: () => Promise<T> | T, done: (value: T) => boolean, limit = 10_000): Promise<T> {
  const deadline = Date.now() + limit;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`${what} にならない。最後の値:\n${JSON.stringify(value, null, 1)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const untilShown = (text: string | RegExp, limit?: number) =>
  until(String(text), screenText, (shown) => (typeof text === "string" ? shown.includes(text) : text.test(shown)), limit);

const count = (text: string, part: string) => text.split(part).length - 1;

const button = (label: string) => page.locator(`.keys ::-p-aria([name="${label}"][role="button"])`);

async function run(command: string): Promise<void> {
  await page.keyboard.type(command);
  await page.keyboard.press("Enter");
}

async function shoot(name: string): Promise<void> {
  if (shots) await page.screenshot({ path: join(shots, `${name}.png`) as `${string}.png` });
}

async function step(name: string, check: () => Promise<string | void>): Promise<void> {
  const startedAt = performance.now();
  const note = await check();
  console.log(`ok ${name}（${Math.round(performance.now() - startedAt)} ms）${note ? `: ${note}` : ""}`);
}

async function testDevice(name: string, viewport: Viewport): Promise<void> {
  console.log(`\n# ${name} ${viewport.width}x${viewport.height}`);
  const context = await browser.createBrowserContext();
  page = await context.newPage();
  const problems: string[] = [];
  page.on("pageerror", (error) => problems.push(String(error)));
  page.on("console", (message) => message.type() === "error" && problems.push(message.text()));
  await page.setViewport(viewport);
  const touch = viewport.hasTouch === true;
  if (touch) await page.evaluateOnNewDocument(FAKE_KEYBOARD);

  /** headless の Chrome のクリップボードは、Mac のものとは別。 */
  const copy = async (text: string) => {
    await context.overridePermissions(origin, ["clipboard-read", "clipboard-sanitized-write"]);
    await page.evaluate((text) => (globalThis as any).navigator.clipboard.writeText(text), text);
  };

  await step("一覧が出て、届かないマシンがあっても、もう 1 台は使える", async () => {
    await page.goto(bridge.url);
    await page.waitForSelector(ROW);
    await until("asleep が切れていると出る", () => page.$eval('[data-machine="asleep"]', (node) => node.textContent ?? ""), (text) => text.includes("Can't reach it"));
    assert.equal(await page.$eval('[data-machine="local"] summary', (node) => node.textContent), "localConnected");
    await shoot(`${name}-1-list`);
  });

  await step("選ぶまでは、端末につながない", async () => {
    assert.deepEqual(terminal.size(), unseen);
  });

  await step("選ぶと画面が写り、端末の大きさが画面に合う", async () => {
    await page.locator(ROW).click();
    const size = await until("大きさが変わる", () => terminal.size(), ({ cols }) => cols !== unseen.cols);
    await untilShown("test>");
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(terminal.size(), size, "開いたあとで、もう 1 度大きさが変わった");
    if (touch) await page.locator(".xterm-screen").click();
    return `${size.cols}x${size.rows}`;
  });

  await step("打った文字が 1 度だけ届く", async () => {
    await run("echo typed-$((40+2))");
    const shown = await untilShown("typed-42");
    assert.equal(count(shown, "echo typed-$((40+2))"), 1);
    assert.equal(count(shown, "typed-42"), 1);
  });

  await step("IME で決めた日本語が 1 度だけ届く", async () => {
    const cdp = await page.createCDPSession();
    await page.keyboard.type("echo ime-");
    for (const text of ["あ", "あい", "あいう"]) {
      await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Process", windowsVirtualKeyCode: 229 });
      await cdp.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
    }
    await cdp.send("Input.insertText", { text: "あいう" });
    await run("-ok");
    const shown = await untilShown(/^ime-あいう-ok$/m);
    assert.equal(count(shown, "あいう"), 2, shown);
  });

  await step("core は絵文字を 2 桁に数える（screen.test.ts が xterm も 2 桁にしている）", async () => {
    await run("printf '\\r✅\\033[6n'; read -rs -d R place; echo \" column-${place##*;}\"");
    await untilShown("column-3");
  });

  await step("sleep 100 を Ctrl+C で止める", async () => {
    // 始まる前に送った Ctrl+C は sleep に届かないので、始まったのを見てから押す。
    await run("sh -c 'echo sleeping-$((5+5)); exec sleep 100'");
    await untilShown(/^sleeping-10$/m);
    if (touch) {
      await button("Ctrl+C").click();
    } else {
      await page.keyboard.down("Control");
      await page.keyboard.press("c");
      await page.keyboard.up("Control");
    }
    await untilShown("^C");
    await run("echo after-sleep-$((1+1))");
    await untilShown("after-sleep-2");
  });

  await step("矢印で前のコマンドを呼び戻す", async () => {
    await run("echo recalled-$RANDOM");
    const first = await untilShown(/^recalled-\d+$/m);
    const before = [...first.matchAll(/^recalled-\d+$/gm)].length;
    if (touch) {
      await button("Arrows").click();
      await button("Up").click();
      await shoot(`${name}-7-arrows`);
      await button("Arrows").click();
    } else {
      await page.keyboard.press("ArrowUp");
    }
    await page.keyboard.press("Enter");
    await until("もう 1 度動く", screenText, (shown) => [...shown.matchAll(/^recalled-\d+$/gm)].length === before + 1);
  });

  if (!touch) {
    await step("ブラウザの貼り付けで、改行の入った文字を、動かさずに入れる", async () => {
      await copy("echo pasted-$((1+0))\necho pasted-$((1+1))");
      await page.keyboard.down("Meta");
      await page.keyboard.press("v", { commands: ["Paste"] });
      await page.keyboard.up("Meta");
      const shown = await untilShown("echo pasted-$((1+1))");
      assert.ok(!shown.includes("pasted-1\n"), "Enter の前に動いた");
      await page.keyboard.press("Enter");
      await untilShown(/^pasted-1\npasted-2$/m);
    });
  }

  if (touch) {
    await step("Ctrl を押してから打った 1 文字に、Ctrl が付く", async () => {
      await page.keyboard.type("to-be-erased");
      await untilShown("to-be-erased");
      const pressed = () => page.$eval(".keys [aria-label=Ctrl]", (node) => node.getAttribute("aria-pressed"));
      await button("Ctrl").click();
      assert.equal(await pressed(), "true");
      await page.keyboard.type("u");
      await until("行が消える", screenText, (shown) => !shown.includes("to-be-erased"));
      assert.equal(await pressed(), "false");
      await page.keyboard.type("u");
      await untilShown(/test> u$/m);
      await page.keyboard.press("Backspace");
    });

    await step("Shift+Tab と、Alt の付いた Enter が、プログラムに届く", async () => {
      await run("cat -v");
      await button("Shift+Tab").click();
      await button("Alt").click();
      await button("Enter").click();
      await untilShown(/^\^\[\[Z\^\[$/m);
      await button("Ctrl+C").click();
      await run("echo after-cat-$((1+1))");
      await untilShown("after-cat-2");
    });

    await step("帯のボタンを押しても、端末からフォーカスが移らない", async () => {
      await button("Esc").click();
      assert.equal(await page.evaluate("document.activeElement.className"), "xterm-helper-textarea");
      const heights = await page.$$eval(".keys button", (nodes) => nodes.map((node) => node.getBoundingClientRect().height));
      assert.ok(heights.every((height) => height >= 44), String(heights));
      await run("");
    });

    await step("「貼り付け」で、改行の入った文字を、動かさずに入れる", async () => {
      await copy("echo pasted-$((1+0))\necho pasted-$((1+1))");
      await button("Paste").click();
      const shown = await untilShown("echo pasted-$((1+1))");
      assert.ok(!shown.includes("pasted-1\n"), "Enter の前に動いた");
      await page.keyboard.press("Enter");
      await untilShown(/^pasted-1\npasted-2$/m);
    });

    await step("クリップボードを読めなければ、入力欄を開く。1 度押すと入るだけで、もう 1 度押すと動く", async () => {
      await context.clearPermissionOverrides();
      const cdp = await page.createCDPSession();
      const browserContextId = context.id ?? "";
      await cdp.send("Browser.setPermission", {
        origin,
        permission: { name: "clipboard-read" },
        setting: "denied",
        browserContextId,
      });
      await button("Paste").click();
      await page.waitForSelector(".write textarea", { visible: true });
      await page.keyboard.type("echo from-field-$((2+1))");
      await page.keyboard.press("Enter");
      await page.keyboard.type("echo from-field-$((2+2))");
      await shoot(`${name}-4-field`);
      await page.locator(".card .enter").click();
      const shown = await untilShown("echo from-field-$((2+2))");
      assert.ok(!shown.includes("from-field-3"), "Enter の前に動いた");
      await page.locator(".card .enter").click();
      await untilShown(/^from-field-3\nfrom-field-4$/m);
      await button("Keyboard").click();
      await until("端末に戻る", () => page.evaluate("document.activeElement.className"), (focused) => focused === "xterm-helper-textarea");
    });
  }

  await step(`${touch ? "選んだ" : "落とした"}ファイルが、元のまま端末のそばに届き、貼り付いたパスをシェルが 1 つずつの引数として読む`, async () => {
    const files = { "IMG 0001.PNG": makePng(60, 40, noise), "発表 $(touch pwned).pdf": PDF, "日本語.bin": randomBytes(700_000) };
    const paths = Object.entries(files).map(([name, bytes]) => {
      writeFileSync(join(cwd, name), bytes);
      return join(cwd, name);
    });
    await run("clear");
    await page.keyboard.type("shasum -a 256 ");
    if (touch) {
      const [chooser] = await Promise.all([page.waitForFileChooser(), button("Files").click()]);
      await chooser.accept(paths);
    } else {
      await dropFiles(page, ".xterm-screen", ...paths);
    }
    const joined = async () => (await screenText()).replaceAll("\n", "");
    await until("3 つとも貼り付く", joined, (text) => /file-\d{8}-\d{6}(-\d+)?\.bin/.test(text));
    await page.keyboard.press("Enter");
    const digests = Object.values(files).map((bytes) => createHash("sha256").update(bytes).digest("hex"));
    const shown = await until("シェルが 3 つとも読む", joined, (text) => digests.every((digest) => text.includes(digest)));
    const landed = digests.map((digest) => new RegExp(`${digest} *(/\\S+?\\.(png|pdf|bin))`).exec(shown)?.[1] ?? "");
    for (const [i, bytes] of Object.values(files).entries()) assert.ok(readFileSync(landed[i] ?? "").equals(bytes), landed[i]);
    assert.equal(existsSync(join(cwd, "pwned")), false);
    placed.push(...landed);
    await shoot(`${name}-7-files`);
    return landed.map((path) => path.split("/").at(-1)).join("、");
  });

  await step("切れたら、操作しなくても同じ端末に戻る。遡れる行は二重にならない", async () => {
    await run("clear; printf '\\033[3J'; seq -f 'line-%g.' 1 300; echo before-drop");
    await untilShown(/^before-drop$/m);
    bridge.dropAll();
    await until("切れたと出る", () => page.$$eval(".stage .notice", (nodes) => nodes.map((node) => node.textContent ?? "").join()), (text) => text !== "");
    assert.match(await screenText(), /^before-drop$/m, "切れている間、前の画面が消えた");
    await shoot(`${name}-3-reconnecting`);
    const startedAt = performance.now();
    await until("知らせが消える", () => page.$$(".stage .notice").then((nodes) => nodes.length), (length) => length === 0);
    const elapsed = Math.round(performance.now() - startedAt);
    await run("echo after-drop");
    await untilShown(/^after-drop$/m);
    const all = await allText();
    assert.equal(count(all, "line-1.\n"), 1, "遡れる行の数");
    assert.equal(count(all, "line-300.\n"), 1, "画面の行の数");
    assert.equal(count(all, "\nbefore-drop\n"), 1);
    return `${elapsed} ms で戻った`;
  });

  await step("1 MiB を超える横長の書き直しが、止まらない", async () => {
    const before = received;
    await run("sh big.sh");
    await untilShown(/^BIG-END$/m, 60_000);
    const bytes = received - before;
    await run("echo still-$((3+1))");
    await untilShown("still-4");
    assert.ok(bytes > 1024 * 1024, `${bytes} バイトしか届いていない`);
    return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
  });

  if (touch) {
    await step("指でなぞって遡る", async () => {
      await run("clear; seq 1 300");
      await untilShown(/^300$/m);
      const box = await page.$eval(".xterm-screen", (node) => node.getBoundingClientRect().toJSON());
      const x = box.x + box.width / 2;
      await page.touchscreen.touchStart(x, box.y + 100);
      for (let y = 120; y <= 400; y += 20) await page.touchscreen.touchMove(x, box.y + y);
      await page.touchscreen.touchEnd();
      await until("300 が画面の外に出る", screenText, (shown) => !/^300$/m.test(shown) && /^2\d\d$/m.test(shown));
      await page.keyboard.press("Enter");
      await untilShown(/^300$/m);
    });
  }

  if (touch) {
    await step("ソフトキーボードが出ると、帯がその上に付き、端末が低くなる。閉じると戻る", async () => {
      const before = terminal.size();
      const view = keyboardView(viewport);
      await page.evaluate(`showKeyboard(${view.height}, ${view.top})`);
      const during = await until("低くなる", () => terminal.size(), ({ rows }) => rows < before.rows);
      const bar = await page.$eval(".keys", (node) => node.getBoundingClientRect().toJSON());
      assert.equal(bar.bottom, view.top + view.height, "帯の下端が、見えている範囲の下端にない");
      await shoot(`${name}-6-keyboard`);
      await page.evaluate("showKeyboard(null, 0)");
      await until("元に戻る", () => terminal.size(), ({ rows }) => rows === before.rows);
      await until("欄を離れる", () => page.evaluate(() => document.activeElement?.tagName), (tag) => tag !== "TEXTAREA");
      // 人と同じく、端末を触ってから外付けのキーで打つ。
      await page.tap(".xterm-screen");
      return `${before.rows} 行 → ${during.rows} 行`;
    });
  }

  await step("画面の向きを変えると、端末の大きさが付いてくる", async () => {
    const before = terminal.size();
    await page.setViewport({ ...viewport, width: viewport.height, height: viewport.width });
    const after = await until("大きさが変わる", () => terminal.size(), ({ rows }) => rows !== before.rows);
    await page.setViewport(viewport);
    await until("元に戻る", () => terminal.size(), ({ cols, rows }) => cols === before.cols && rows === before.rows);
    return `${before.cols}x${before.rows} → ${after.cols}x${after.rows}`;
  });

  if (touch) {
    await step("OSC 8 の文字と少し右をタップして開き、ないパスでは知らせが出る", async () => {
      await run("clear; printf '\\033]8;;big.sh\\007source\\033]8;;\\007\\n\\n./absent.png\\n'");
      await untilShown(/^source$/m);
      await until("下線が 2 本", () => page.$$(".term-links i").then((bars) => bars.length), (n) => n === 2);
      const tap = async (index: number, outside = false) => {
        const box = await page.$$eval(".term-links i", (bars, i) => bars[i]!.getBoundingClientRect().toJSON(), index);
        await page.touchscreen.tap(outside ? box.right + 8 : box.left + 4, box.top + box.height / 2);
      };
      for (const outside of [false, true]) {
        await tap(0, outside);
        await page.waitForSelector(".choice-path");
        assert.equal(await page.$eval(".choice-path", (node) => node.getAttribute("title")), join(cwd, "big.sh"));
        await page.keyboard.press("Escape");
        await page.waitForSelector(".choice-path", { hidden: true });
      }
      await tap(1);
      await until("不在の知らせ", () => page.$$eval(".made .notice", (nodes) => nodes.map((n) => n.textContent)),
        (texts) => texts.includes("Can't find absent.png"));
      await page.tap(".xterm-screen");
    });
  }

  await step("再読み込みしても、同じ端末に戻る", async () => {
    await run("clear; echo before-reload");
    await untilShown(/^before-reload$/m);
    await shoot(`${name}-2-terminal`);
    await page.reload();
    await untilShown(/^before-reload$/m);
  });

  await step("「戻る」で一覧に戻り、端末から離れる", async () => {
    await page.goBack();
    await until("どの行も選ばれていない", () => page.$$('.row[aria-current="true"]').then((rows) => rows.length), (length) => length === 0);
    assert.equal(await page.$eval(ROW, (row) => row.getBoundingClientRect().height > 0), true);
    await until("誰も見ていない大きさに戻る", () => terminal.size(), ({ cols }) => cols === unseen.cols);
    await shoot(`${name}-5-back`);
  });

  // 届かないマシンを 4003 で閉じるので、Chrome は WebSocket のエラーを出さない。
  assert.deepEqual(problems, []);
  await context.close();
}

/** 遡れる行も含めた全部。人がするのと同じく、すべて選んでコピーする。 */
async function allText(): Promise<string> {
  const copied = page.evaluate(
    'new Promise((resolve) => addEventListener("copy", (event) => resolve(event.clipboardData.getData("text/plain")), { once: true }))',
  ) as Promise<string>;
  await page.keyboard.down("Meta");
  await page.keyboard.press("a");
  await page.keyboard.up("Meta");
  await page.evaluate('document.execCommand("copy")');
  const text = await copied;
  await page.evaluate("getSelection().removeAllRanges()");
  return text.replace(/[ \t]+$/gm, "");
}

try {
  for (const [name, viewport] of Object.entries(DEVICES)) {
    if (!only || only === name) await testDevice(name, viewport);
  }
  assert.deepEqual(violations, []);
} catch (error) {
  console.error(error);
  if (page! && !page.isClosed()) {
    console.error(`画面:\n${await screenText().catch(String)}`);
    await shoot("failed");
  }
  process.exitCode = 1;
} finally {
  await browser.close();
  await bridge.close();
  terminal.remove();
  console.log(`\n${terminal.address} を終わらせ、一覧から消えたことを確かめた。見張りが止めた呼び出し: ${violations.length}`);
  const left = placed.filter((path) => existsSync(path));
  console.log(`端末のそばに置いたファイル ${placed.length} 個のうち、端末と一緒に消えずに残ったもの: ${left.length}`);
  if (left.length > 0) process.exitCode = 1;
  // ほかの端末は、人やほかのエージェントも使っているので、この間に始まることも終わることもある。
  const now = listTerminals();
  const changed = [...new Set([...others, ...now])].filter((address) => others.has(address) !== now.has(address));
  console.log(`ほかの端末 ${others.size} 個のうち、この間に始まったか終わったもの: ${changed.join("、") || "なし"}`);
}
