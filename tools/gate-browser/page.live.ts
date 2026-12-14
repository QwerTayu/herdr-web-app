// 登録の画面と、画面のファイルに付くヘッダーを、headless の Chrome で確かめる。`npm run test:gate` で動かす。
// 本番の Worker・公開するものと同じ画面・本物の sshd を使う。Access（edge.ts）・番号・端末（fake-core.ts）は偽物で、
// 手元の herdr-core にも、ほかのマシンにもつながない。
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import puppeteer, { type Browser, type BrowserContext, type Page, type ResponseForRequest, type Viewport } from "puppeteer-core";
import { Authenticator, FakeAccess } from "../../src/hub/testing/access.ts";
import { startHub } from "../../src/hub/testing/local-hub.ts";
import { Line, makeKey, startSshd } from "../../src/hub/testing/local-ssh.ts";
import { dropFiles } from "../dev-bridge/chrome.ts";
import { makePng, noise } from "../dev-bridge/sample-files.ts";
import { Edge, EVIL, HUB } from "./edge.ts";

const CHROME = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const DEVICES = {
  iphone: { width: 393, height: 852, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
  desktop: { width: 1280, height: 800 },
} satisfies Readonly<Record<string, Viewport>>;
const TOUCH_ICON = join(import.meta.dirname, "../../src/web/apple-touch-icon.png");
const WEB = join(import.meta.dirname, "../../dist/web");
const [shots] = process.argv.slice(2);
if (shots) mkdirSync(shots, { recursive: true });

const dir = mkdtempSync(join(tmpdir(), "herdr-gate-browser-"));
const stops: (() => unknown)[] = [() => rmSync(dir, { recursive: true, force: true })];

const access = new FakeAccess();
const phone = new Authenticator();
stops.push(access.install());
const [hostKey, login] = [makeKey(dir, "host"), makeKey(dir, "login")];
const command = [process.execPath, join(import.meta.dirname, "fake-core.ts")];
const sshd = await startSshd({ dir, name: "sshd", hostKeys: [hostKey], login, command });
stops.push(() => sshd.stop());
const box = await Line.to(sshd.port);
stops.push(() => box.stop());
const hub = await startHub({
  web: WEB,
  vars: {
    ACCESS_TEAM_DOMAIN: access.teamDomain,
    ACCESS_AUD: access.audience,
    TOTP_SECRET: phone.secret,
    MACHINES: { box: { address: `127.0.0.1:${box.port}`, user: userInfo().username, hostKey: hostKey.publicKey } },
    SSH_KEY: login.privateKey,
  },
});
stops.push(() => hub.stop());
const edge = new Edge(dir, access, hub);
const port = await edge.listen();
stops.push(() => edge.stop());

async function launch(...options: string[]): Promise<Browser> {
  const hosts = `--host-resolver-rules=MAP *.example.com 127.0.0.1:${port}, MAP ${access.teamDomain} 127.0.0.1:${port}`;
  // acceptInsecureCerts だと、Chrome は安全な接続とみなさず、アプリとして入れさせない。
  const certificate = `--ignore-certificate-errors-spki-list=${edge.certificateKey}`;
  const launched = await puppeteer.launch({ executablePath: CHROME, headless: true, args: [hosts, certificate, ...options] });
  stops.push(() => launched.close());
  return launched;
}
const browser = await launch();

/** Content-Security-Policy が止めたものと、捕まえていない例外。 */
const problems: string[] = [];
let page: Page;

async function until<T>(what: string, read: () => Promise<T> | T, done: (value: T) => boolean, limit = 10_000): Promise<T> {
  const deadline = Date.now() + limit;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`${what} にならない。最後の値:\n${JSON.stringify(value, null, 1)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function step(name: string, check: () => Promise<string | void>): Promise<void> {
  const startedAt = performance.now();
  const note = await check();
  console.log(`ok ${name}（${Math.round(performance.now() - startedAt)} ms）${note ? `: ${note}` : ""}`);
}

async function shoot(name: string): Promise<void> {
  if (shots) await page.screenshot({ path: join(shots, `${name}.png`) as `${string}.png` });
}

async function open(context: BrowserContext, viewport: Viewport): Promise<Page> {
  return prepare(await context.newPage(), viewport);
}

async function prepare(page: Page, viewport: Viewport): Promise<Page> {
  await page.setViewport(viewport);
  page.on("pageerror", (error) => problems.push(String(error)));
  await page.exposeFunction("reportViolation", (what: string) => problems.push(`CSP: ${what}`));
  await page.evaluateOnNewDocument(
    'addEventListener("securitypolicyviolation", (event) => reportViolation(`${event.violatedDirective} ${event.blockedURI}`))',
  );
  return page;
}

/** ページを開き直している途中は、空とみなす。 */
const textOf = (on: Page) => on.evaluate("document.body.innerText").then(String, () => "");

const shown = (text: string, on = page, limit?: number) =>
  until(`「${text}」が出る`, () => textOf(on), (all) => all.includes(text), limit);

const button = (label: string, on = page) => on.locator(`::-p-aria([name="${label}"][role="button"])`);

const focused = () => page.evaluate("document.activeElement.textContent").then(String);

/** 指で触れない PC では、Tab で進んで Enter で押す。 */
async function press(viewport: Viewport, label: string): Promise<void> {
  if (viewport.hasTouch) {
    // 「すべて外す」は、出てすぐには押せない。
    await page.waitForFunction("document.getAnimations().length === 0");
    return button(label).click();
  }
  for (let tabs = 0; (await focused()) !== label; tabs++) {
    assert.ok(tabs < 20, `Tab で「${label}」に着かない`);
    await page.keyboard.press("Tab");
  }
  await page.keyboard.press("Enter");
}

const rectsOf = (selector: string) =>
  page.$$eval(selector, (nodes: any[]) => nodes.map((node) => node.getBoundingClientRect().toJSON()));

const htmlOf = (on: Page) => on.evaluate("document.documentElement.outerHTML").then(String);

/** 偽の端末の名前・中身・打ったものが、見えないところも含めて、ページに残っていない。 */
async function expectNoTerminals(on = page): Promise<void> {
  assert.doesNotMatch(await htmlOf(on), /fake|you typed/);
}

/** 新しく開いたページは、前に見ていた端末から始まる。狭い画面では、一覧に戻らないと見えない。 */
async function showList(): Promise<void> {
  await page.waitForSelector(".workspace");
  if (await page.$('[data-wide="false"][data-view="terminal"]')) await button("‹ List").click();
}

/** 一覧の見出しの Settings から、登録したブラウザの一覧を開く。 */
async function openSettings(): Promise<void> {
  await showList();
  await button("Settings").click();
  await page.waitForSelector(".settings .remove-all");
}

/** 設定の窓の、このブラウザの行の Remove。 */
const THIS_REMOVE = ".settings .browser-row:has(.this-browser) .remove";

/** 一覧から端末を選び、1 行打つ。 */
async function useTerminal(viewport: Viewport, text: string): Promise<void> {
  await showList();
  await page.locator('[data-address="t1"]').click();
  if (viewport.hasTouch) await page.locator(".xterm-screen").click();
  await shown("fake>");
  await page.keyboard.type(text);
  await page.keyboard.press("Enter");
  await shown(`you typed: ${text}`);
}

async function enter(text: string): Promise<void> {
  await page.locator("#code").click();
  await page.keyboard.type(text);
  await page.keyboard.press("Enter");
}

/** 番号を入れて、Hub の答えを待つ。 */
async function register(code: string): Promise<number> {
  const answer = page.waitForResponse((response) => response.url() === `${HUB}/api/register`);
  await enter(code);
  return (await answer).status();
}

async function signIn(): Promise<void> {
  await page.waitForSelector("#enter");
  await Promise.all([page.waitForNavigation(), page.click("#enter")]);
}

/** ほかのブラウザを登録し、端末を開いたままにする。`script` は、ページより先に動かす。 */
async function leaveOpen(script = ""): Promise<Page> {
  page = await open(await browser.createBrowserContext(), DEVICES.desktop);
  await page.evaluateOnNewDocument(script);
  await page.goto(HUB);
  await signIn();
  await forgetCodes();
  assert.equal(await register(phone.code()), 204);
  await useTerminal(DEVICES.desktop, "secret");
  return page;
}

const registrationCookies = async (context: BrowserContext) =>
  (await context.cookies()).filter(({ name }) => name === "__Host-registration");

/** 使われた番号と、間違えた回数を忘れさせる。 */
async function forgetCodes(): Promise<void> {
  const storage = await hub.hub.getWorker().getDurableObjectStorage("GATE", { name: "gate" });
  await storage.exec("UPDATE codes SET last_step = 0, failures = 0, locked_until = 0");
}

async function testDevice(name: string, viewport: Viewport): Promise<void> {
  console.log(`\n# ${name} ${viewport.width}x${viewport.height}`);
  edge.signedIn = false;
  await forgetCodes();
  const context = await browser.createBrowserContext();
  page = await open(context, viewport);

  await step("ログインすると、登録の画面が出る。SSH は始まらない", async () => {
    const before = box.accepted;
    await page.goto(HUB);
    assert.equal(new URL(page.url()).hostname, access.teamDomain);
    await signIn();
    await shown("Register this browser");
    await shoot(`${name}-1-register`);
    assert.equal(box.accepted, before);
  });

  await step("番号の欄は、認証アプリからの自動入力と数字のキーボードが使え、フォーカスしても拡大されない", async () => {
    const field = await page.$eval("#code", (node: any) => ({
      autocomplete: node.autocomplete,
      inputMode: node.inputMode,
      focused: node === node.ownerDocument.activeElement,
      fontSize: Number.parseFloat(node.ownerDocument.defaultView.getComputedStyle(node).fontSize),
    }));
    assert.deepEqual({ ...field, fontSize: field.fontSize >= 16 }, { autocomplete: "one-time-code", inputMode: "numeric", focused: true, fontSize: true });
  });

  await step("ソフトキーボードで低くなっても、欄・知らせ・ボタンが見えている", async () => {
    await enter("12345");
    await shown("Enter a 6-digit number.");
    await page.evaluate('document.documentElement.style.setProperty("--view-height", "400px")');
    const boxes = await page.$$eval(".registration > *", (nodes: any[]) => nodes.map((node) => node.getBoundingClientRect().toJSON()));
    assert.ok(boxes.every(({ top, bottom }) => top >= 0 && bottom <= 400), JSON.stringify(boxes));
    await shoot(`${name}-2-keyboard`);
    await page.reload();
    await shown("Register this browser");
  });

  await step("番号を間違えると、そう出て、欄が空になる", async () => {
    assert.equal(await register(phone.wrongCode()), 403);
    await shown("The code is wrong or already used.");
    assert.equal(await page.$eval("#code", (node: any) => node.value), "");
    await shoot(`${name}-3-wrong`);
  });

  await step("ログインが切れていれば、ログインを頼む。ページを開き直すと、Access の画面が出る", async () => {
    edge.signedIn = false;
    await enter(phone.code());
    await shown("Login required.");
    await button("Log in").click();
    await signIn();
    await shown("Register this browser");
  });

  await step("5 回間違えると、いつまで待つかが出て、正しい番号も断られる", async () => {
    for (let failures = 2; failures <= 4; failures++) assert.equal(await register(phone.wrongCode()), 403);
    assert.equal(await register(phone.wrongCode()), 429);
    const text = await shown("Registration is locked");
    assert.equal(await register(phone.code()), 429);
    await shoot(`${name}-4-locked`);
    await forgetCodes();
    return /Registration is locked.*/.exec(text)?.[0];
  });

  await step("正しい番号で登録すると一覧が出て、端末に打てる。xterm の色も付く", async () => {
    assert.equal(await register(phone.code()), 204);
    await useTerminal(viewport, "hello");
    const color = await page.$$eval(".xterm-rows span", (nodes: any[]) => {
      const typed = nodes.find((node) => node.textContent.includes("you typed"));
      return typed?.ownerDocument.defaultView.getComputedStyle(typed).color;
    });
    assert.equal(color, "rgb(255, 0, 128)");
    await shoot(`${name}-5-terminal`);
  });

  await step("登録の Cookie は、30 日で切れ、JavaScript からは読めない", async () => {
    const [cookie, ...rest] = await registrationCookies(context);
    assert.ok(cookie && rest.length === 0);
    assert.equal(cookie.domain, "hub.example.com");
    assert.deepEqual([cookie.secure, cookie.httpOnly, cookie.sameSite, cookie.path], [true, true, "Strict", "/"]);
    const days = (cookie.expires - Date.now() / 1000) / 86_400;
    assert.ok(days > 29.9 && days <= 30, String(days));
    assert.doesNotMatch(await page.evaluate("document.cookie").then(String), /registration/);
  });

  await step(`${viewport.hasTouch ? "選んだ" : "落とした"}画像と 8 MB ちょうどのファイルが、Worker と sshd を通って元のまま届く。重い画像も縮めて送れる`, async () => {
    const files = { "shot.png": makePng(60, 40, noise), "big.bin": randomBytes(8 * 1024 * 1024), "heavy.png": makePng(2400, 900, noise) };
    const paths = Object.entries(files).map(([name, bytes]) => {
      writeFileSync(join(dir, name), bytes);
      return join(dir, name);
    });
    const startedAt = performance.now();
    if (viewport.hasTouch) {
      const [chooser] = await Promise.all([page.waitForFileChooser(), button("Files").click()]);
      await chooser.accept(paths);
    } else {
      await dropFiles(page, ".xterm-screen", ...paths);
    }
    const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex").slice(0, 16);
    const screen = () => page.$$eval(".xterm-rows > div", (rows: any[]) => rows.map((row) => row.textContent.trimEnd()).join(""));
    const all = await until("3 つとも貼り付く", screen, (text) => /image-\d{8}-\d{6}\.jpg/.test(text), 60_000);
    assert.match(all, new RegExp(`/files/${digest(files["shot.png"])}/image-[0-9]{8}-[0-9]{6}\\.png *\\/files/${digest(files["big.bin"])}/big\\.bin`));
    await shoot(`${name}-5-files`);
    return `${Math.round(performance.now() - startedAt)} ms`;
  });

  await step("再読み込みしても登録は続き、同じ端末に戻る", async () => {
    await page.reload();
    await shown("fake>");
  });

  await step("Access の期限が切れると、開いたままの端末も切れ、中身が消えて、ログインを頼む", async () => {
    edge.signedInUntil = Date.now() + 5_000;
    await page.reload();
    await shown("fake>");
    await shown("Login required.", page, 30_000);
    const late = Date.now() - edge.signedInUntil;
    assert.ok(late >= 0);
    await expectNoTerminals();
    await until("SSH が切れる", () => box.open, (open) => open === 0);
    await shoot(`${name}-6-signed-out`);
    await button("Log in").click();
    await signIn();
    await shown("fake>");
    return `期限から ${late} ms で切れた`;
  });

  await step("ほかのサイトは、この画面を枠に入れることも、登録を外すことも、端末につなぐこともできない", async () => {
    const before = box.accepted;
    const evil = await context.newPage();
    await evil.goto(EVIL);
    const frame = await until("枠が読まれる", () => evil.frames()[1], (frame) => frame !== undefined && frame.url() !== "");
    assert.notEqual(frame?.url(), `${HUB}/`);
    const result = await evil.evaluate(`(async () => {
      for (const path of ["/api/unregister", "/api/unregister-all"]) {
        await fetch("${HUB}" + path, { method: "POST", mode: "no-cors", credentials: "include" });
      }
      return new Promise((resolve) => {
        const socket = new WebSocket("${HUB.replace("https", "wss")}/ws/box");
        socket.onopen = () => resolve("open");
        socket.onerror = () => resolve("refused");
      });
    })()`);
    assert.equal(result, "refused");
    assert.equal(box.accepted, before);
    await evil.close();
    await page.reload();
    await shown("fake>");
  });

  await step("登録を外すと Access からもログアウトし、ほかのタブの端末もすぐに消える", async () => {
    const other = page;
    await useTerminal(viewport, "secret");
    page = await open(context, viewport);
    await page.goto(HUB);
    await openSettings();
    await page.locator(THIS_REMOVE).click();
    await shown("log out of Access too?");
    await shoot(`${name}-7-unregister`);
    const heights = await page.$$eval(".unregister-ask button", (nodes: any[]) => nodes.map((node) => node.getBoundingClientRect().height));
    assert.ok(heights.length === 2 && heights.every((height) => height >= 44), String(heights));
    await button("Cancel").click();
    await page.waitForSelector(THIS_REMOVE);

    edge.signedIn = false;
    await page.locator(THIS_REMOVE).click();
    await button("Remove").click();
    await shown("been removed yet.");
    assert.equal((await registrationCookies(context)).length, 1);
    await expectNoTerminals();
    edge.signedIn = true;
    await page.reload();
    // xterm は、見えているタブでだけ描く。
    await other.bringToFront();
    await other.reload();
    await shown("fake>", other);
    await page.bringToFront();

    await openSettings();
    await page.locator(THIS_REMOVE).click();
    await button("Remove").click();
    const startedAt = performance.now();
    await shown("logged out");
    assert.deepEqual(await registrationCookies(context), []);
    await shown("Register this browser", other, 3_000);
    const elapsed = Math.round(performance.now() - startedAt);
    for (const tab of [other, page]) await expectNoTerminals(tab);
    await until("SSH がすべて切れる", () => box.open, (open) => open === 0);
    // 次の人は、登録の画面にも着けない。
    await page.goto(HUB);
    assert.equal(new URL(page.url()).hostname, access.teamDomain);
    await page.close();
    page = other;
    await page.bringToFront();
    await shoot(`${name}-8-other-tab`);
    await enter("123456");
    await shown("Login required.");
    await button("Log in").click();
    await signIn();
    await shown("Register this browser");
    return `ほかのタブは ${elapsed} ms で移った`;
  });

  await step("すべての登録を外すと、置いてきたブラウザの端末も、隠れて接続を休んでいるものも消え、登録し直しになる", async () => {
    const opener = "Remove all browsers…";
    await forgetCodes();
    assert.equal(await register(phone.code()), 204);
    const here = page;
    const left = await leaveOpen();
    // 5 分ごとの確かめを、2 秒ごとにする。
    const resting = await leaveOpen("const every = setInterval; setInterval = (run, ms) => every(run, ms === 300_000 ? 2_000 : ms);");
    await resting.browserContext().newPage();
    await shown("The connection pauses while the screen is hidden.", resting);
    assert.match(await htmlOf(resting), /you typed: secret/);
    await until("隠れたタブの SSH が切れる", () => box.open, (open) => open === 2);
    page = here;
    await page.bringToFront();
    await shown("Connected");

    const [settings] = await rectsOf(".settings-open");
    assert.ok(settings.height >= 44, JSON.stringify(settings));
    await openSettings();
    // この窓の 3 つの登録（ここ・置いてきたもの・隠れたもの）が出る。
    const rows = await page.$$eval(".settings .browser-row", (nodes: any[]) => nodes.map((node) => node.textContent));
    assert.equal(rows.length, 3, JSON.stringify(rows));
    assert.ok(rows[0].includes("This browser"), JSON.stringify(rows));
    const [all] = await rectsOf(".settings .remove-all");
    assert.ok(!viewport.hasTouch || all.height >= 44, JSON.stringify(all));
    await shoot(`${name}-9-list`);
    await press(viewport, opener);
    await shown("Remove the registrations of all browsers, including this one");
    assert.equal(await focused(), "Cancel");
    const answers = await rectsOf(".unregister-ask button");
    assert.ok(answers.length === 2 && answers.every(({ height, bottom }) => height >= 44 && bottom <= viewport.height), JSON.stringify(answers));
    await shoot(`${name}-10-unregister-all`);
    await press(viewport, "Cancel");
    assert.equal(await focused(), opener);

    const before = box.accepted;
    await press(viewport, opener);
    await press(viewport, "Remove all");
    const startedAt = performance.now();
    await shown("logged out");
    assert.deepEqual(await registrationCookies(context), []);
    await shown("Login required.", resting);
    await expectNoTerminals(resting);
    await shown("Login required.", left, 20_000);
    const elapsed = Math.round(performance.now() - startedAt);
    await expectNoTerminals(left);
    assert.equal(box.accepted, before);
    await until("SSH がすべて切れる", () => box.open, (open) => open === 0);

    page = left;
    await page.bringToFront();
    await button("Log in").click();
    await signIn();
    await shown("Register this browser");
    for (const other of [left, resting]) await other.browserContext().close();
    page = here;
    await page.goto(HUB);
    await signIn();
    await shown("Register this browser");
    return `置いてきたブラウザは ${elapsed} ms で移った`;
  });

  await step("外した答えが届かなくても、登録がなくなっていれば、このブラウザだけならログアウトまで進み、すべてなら人に任せる", async () => {
    const registerAgain = async () => {
      await forgetCodes();
      assert.equal(await register(phone.code()), 204);
      await useTerminal(viewport, "secret");
      if (viewport.hasTouch) await button("‹ List").click();
    };
    /** 一覧が出てから、`trouble` で答えが届かないようにして外す。 */
    const unregister = async (browsers: "this" | "all", trouble: () => unknown) => {
      await openSettings();
      await trouble();
      await (browsers === "all" ? button("Remove all browsers…") : page.locator(THIS_REMOVE)).click();
      // 「すべて外す」は、出てすぐには押せない。
      await page.waitForFunction("document.getAnimations().length === 0");
      await button(browsers === "all" ? "Remove all" : "Remove").click();
    };
    await registerAgain();
    await unregister("all", () => (edge.losesAnswers = true));
    await shown("unclear whether the other browsers' registrations were removed.");
    edge.losesAnswers = false;
    await expectNoTerminals();
    await shoot(`${name}-11-answer-lost`);
    // 開き直すと、外そうとしたことは忘れる。ログアウトはできる。
    await page.reload();
    assert.doesNotMatch(await shown("Register this browser"), /unclear whether/);
    await button("Log out").click();
    await shown("logged out");
    await page.goto(HUB);
    await signIn();

    await registerAgain();
    await unregister("this", () => page.setOfflineMode(true));
    await shown("No answer from the Hub, so");
    await button("Cancel").click();
    await page.waitForSelector(THIS_REMOVE);
    // ほかのタブからの知らせ。やめたあとなので、ログアウトはしない。
    await page.evaluate('new BroadcastChannel("herdr-web-app").postMessage({ kind: "registrationNeeded" })');
    await shown("Register this browser");
    await page.setOfflineMode(false);
    await page.reload();
    await shown("Connected");

    await unregister("this", () => (edge.losesAnswers = true));
    await shown("logged out");
    edge.losesAnswers = false;
    await expectNoTerminals();
    await page.goto(HUB);
    await signIn();
    await shown("Register this browser");
  });

  await step("Content-Security-Policy は、この画面が使うものを 1 つも止めず、外のホストは止める", async () => {
    assert.equal(problems.join("\n"), "");
    const response = await page.goto(HUB);
    const headers = response?.headers() ?? {};
    assert.match(headers["content-security-policy"] ?? "", /frame-ancestors 'none'/);
    assert.deepEqual([headers["x-content-type-options"], headers["referrer-policy"]], ["nosniff", "no-referrer"]);
    assert.equal(headers["strict-transport-security"], "max-age=31536000");
    await page.evaluate(`fetch("${EVIL}/").catch(() => {})`);
    await until("止めたことがわかる", () => problems.splice(0), (found) => found.some((what) => what.startsWith("CSP: connect-src")));
  });

  await step("pdf.js の worker と、WebAssembly の代わりの JavaScript は JavaScript として、CMap はバイト列として届く", async () => {
    const worker = readdirSync(join(WEB, "assets")).find((name) => /^pdf\.worker.*\.mjs$/.test(name));
    const [data] = readdirSync(join(WEB, "pdfjs"));
    const paths = [`/assets/${worker}`, `/pdfjs/${data}/wasm/jbig2_nowasm_fallback.js`, `/pdfjs/${data}/cmaps/UniJIS-UCS2-H.bcmap`];
    const answers = (await page.evaluate(
      `Promise.all(${JSON.stringify(paths)}.map(async (path) => { const answer = await fetch(path); return answer.status + " " + answer.headers.get("content-type"); }))`,
    )) as string[];
    assert.deepEqual(
      answers.map((answer) => /^200 .*javascript/.test(answer)),
      [true, true, false],
      answers.join(", "),
    );
    assert.match(answers[2] ?? "", /^200 /);
    return answers.join(", ");
  });
  await context.close();
}

const serviceWorkers = () => page.evaluate("navigator.serviceWorker.getRegistrations().then((all) => all.length)");

/** タブで開いた画面から、アプリとして入れられること。`PWA.install` は、この Mac の ~/Applications にアプリを作るので、入れはしない。 */
async function testInstallable(): Promise<void> {
  console.log("\n# アプリとして入れる");
  edge.signedIn = false;
  await forgetCodes();
  // createBrowserContext() はシークレットウインドウと同じ扱いで、入れられない。
  page = await open(browser.defaultBrowserContext(), DEVICES.desktop);
  await page.goto(HUB);
  await signIn();
  await shown("Register this browser");
  const cdp = await page.createCDPSession();

  await step("Access の内側のマニフェストとアイコンを Chrome が読み、アプリとして入れられると答える", async () => {
    const { data, errors, manifest } = await cdp.send("Page.getAppManifest");
    assert.deepEqual(errors, []);
    const { installabilityErrors } = await cdp.send("Page.getInstallabilityErrors");
    assert.deepEqual(installabilityErrors, []);
    const icons = await page.evaluate(`Promise.all(${JSON.stringify(manifest.icons?.map(({ url }) => url))}.map(async (url) => {
      const answer = await fetch(url);
      const { width, height } = await createImageBitmap(await answer.blob());
      return answer.headers.get("content-type") + " " + width + "x" + height;
    }))`);
    assert.deepEqual(icons, ["image/png 192x192", "image/png 512x512", "image/png 512x512"]);
    const background = await page.evaluate("getComputedStyle(document.body).backgroundColor").then(String);
    const hex = (background.match(/\d+/g) ?? []).map((value) => Number(value).toString(16).padStart(2, "0")).join("");
    assert.equal(JSON.parse(data ?? "").background_color, `#${hex}`);
    return `${manifest.name}、地の色 #${hex}`;
  });

  await step("iOS には、取りに行かずに済むように、アイコンの中身を渡す。ほかのブラウザには、ファイルの場所を渡す", async () => {
    const iconOf = (page: Page) => page.$eval('link[rel="apple-touch-icon"]', (link: any) => String(link.href));
    assert.match(await iconOf(page), new RegExp(`^${HUB}/`));
    const ios = await open(page.browserContext(), DEVICES.desktop);
    await ios.evaluateOnNewDocument("navigator.standalone = false");
    await ios.goto(HUB);
    await shown("Register this browser", ios);
    assert.deepEqual(Buffer.from((await iconOf(ios)).replace("data:image/png;base64,", ""), "base64"), readFileSync(TOUCH_ICON));
    await ios.close();
    await page.bringToFront();
  });

  await step("ログインが切れてから Chrome がマニフェストを読み直しても、読めないだけで、画面は使える", async () => {
    edge.signedIn = false;
    await page.evaluate('document.querySelector("link[rel=manifest]").href = "/manifest.webmanifest?again"');
    assert.equal((await cdp.send("Page.getAppManifest")).data, "");
    await until("ログインの画面に転送されて止まる", () => problems.splice(0), (found) => found.some((what) => what.startsWith("CSP: manifest-src")));
    edge.signedIn = true;
    assert.equal(await register(phone.code()), 204);
    await shown("Connected");
    problems.length = 0;
  });

  await step("タブには「読み直す」を出さない。service worker もない", async () => {
    assert.doesNotMatch(await textOf(page), /Reload/);
    assert.equal(await serviceWorkers(), 0);
  });
  await page.close();
}

/** ブラウザの帯のない窓で開いたとき。何も入れずに、Chrome の `--app` で開く。 */
async function testApp(): Promise<void> {
  console.log("\n# ブラウザの帯のない窓");
  edge.signedIn = false;
  await forgetCodes();
  const [window] = await (await launch(`--app=${HUB}`)).pages();
  assert.ok(window);
  page = await prepare(window, DEVICES.iphone);
  const reloadWith = (label: string) => Promise.all([page.waitForNavigation(), button(label).click()]);
  const standalone = () => page.evaluate('matchMedia("(display-mode: standalone)").matches');
  await page.goto(HUB);

  await step("ログインすると窓の中で戻り、登録の画面から読み直せる", async () => {
    await signIn();
    await shown("Register this browser");
    assert.equal(await standalone(), true);
    const [reload] = await rectsOf(".reload");
    assert.ok(reload.height >= 44, JSON.stringify(reload));
    await shoot("app-1-register");
    await reloadWith("Reload");
    await shown("Register this browser");
  });

  await step("一覧の終わりに「読み直す」があり、設定のボタンは見出しにある", async () => {
    assert.equal(await register(phone.code()), 204);
    await shown("Connected");
    const [reload, settings] = [...(await rectsOf(".reload")), ...(await rectsOf(".list > .bar > .settings-open"))];
    assert.ok(reload.height >= 44 && settings.height >= 44, JSON.stringify([reload, settings]));
    await shoot("app-2-list");
    await reloadWith("Reload");
    await shown("Connected");
    await useTerminal(DEVICES.iphone, "hello");
    await shoot("app-3-terminal");
  });

  await step("一覧を読めないどの画面からも、ページを読み直せる", async () => {
    let refusal: Partial<ResponseForRequest> | null = null;
    await page.setRequestInterception(true);
    page.on("request", (request) => {
      if (refusal && request.url() === `${HUB}/api/machines`) return void request.respond(refusal);
      void request.continue();
    });
    const screens = [
      { text: "Can't reach the Hub.", label: "Reload", answer: { status: 503 } },
      { text: "The Hub is misconfigured.", label: "Try again", answer: { status: 500, body: '{"reason":"misconfigured","problem":"ACCESS_AUD"}' } },
      { text: "Login required.", label: "Log in", answer: { status: 401 } },
    ];
    for (const [index, { text, label, answer }] of screens.entries()) {
      refusal = answer;
      await page.reload();
      await shown(text);
      await shoot(`app-4-stuck-${index + 1}`);
      await reloadWith(label);
      await shown(text);
    }
    refusal = null;
    await reloadWith("Log in");
    await shown("fake>");
  });

  await step("登録を外してログアウトしても、窓の中でログインの画面に着き、ログインし直すと戻る", async () => {
    const cookies = async () => (await page.browserContext().cookies()).map(({ name }) => name).sort();
    assert.deepEqual(await cookies(), ["CF_Authorization", "__Host-registration"]);
    await openSettings();
    // 登録したときに、ブラウザの種類も送っている。
    assert.doesNotMatch(await page.$eval(".settings .browser-row:has(.this-browser) .browser-name", (node: any) => node.textContent), /Unknown browser/);
    await page.locator(THIS_REMOVE).click();
    await button("Remove").click();
    await page.waitForSelector("#enter");
    assert.equal(new URL(page.url()).hostname, access.teamDomain);
    assert.equal(edge.signedIn, false);
    assert.deepEqual(await cookies(), []);
    await shoot("app-5-signed-out");
    await signIn();
    await shown("Register this browser");
    await button("Log out").click();
    await page.waitForSelector("#enter");
    assert.equal(edge.signedIn, false);
    await signIn();
    await shown("Register this browser");
    assert.equal(await standalone(), true);
    assert.equal(await serviceWorkers(), 0);
    assert.deepEqual(problems, []);
  });
}

try {
  for (const [name, viewport] of Object.entries(DEVICES)) await testDevice(name, viewport);
  await testInstallable();
  await testApp();
} catch (error) {
  console.error(error);
  console.error(`止められたもの: ${JSON.stringify(problems)}`);
  if (page! && !page.isClosed()) {
    console.error(`画面:\n${await textOf(page)}`);
    await shoot("failed");
  }
  process.exitCode = 1;
} finally {
  for (const stop of stops.reverse()) await stop();
}
