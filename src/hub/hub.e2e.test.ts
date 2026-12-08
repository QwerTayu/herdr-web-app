// 手元の入口の Worker を workerd で動かし、本物の sshd につないで、中継を確かめる。門番は gate.e2e.test.ts で確かめる。
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { connect } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import ssh2 from "ssh2";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { TestHarness } from "wrangler";
import { readConfig, readGateConfig } from "./config.ts";
import { rushing } from "./testing/fake-sshd.ts";
import { example, type LocalHub, startHub, type Vars } from "./testing/local-hub.ts";
import { Line, makeKey, type Sshd, startSshd, unusedPort, waitFor } from "./testing/local-ssh.ts";

const HELLO = `${JSON.stringify({ jsonrpc: "2.0", id: 0, method: "hello", params: { generation: 1, framed: true } })}\n`;
const HELLO_REPLY = `${JSON.stringify({ jsonrpc: "2.0", id: 0, result: { method: "hello", framed: true } })}\n`;
/** sshd のログのうち、ログインの試み。 */
const LOGIN_ATTEMPT = /userauth-request/;
const UPGRADE = { Upgrade: "websocket" };
/** 開いたページから同じ origin への GET に、ブラウザが付けるもの。 */
const SAME_ORIGIN = { "Sec-Fetch-Site": "same-origin" };
/** 暗号を使う前の SSH の DISCONNECT。理由は 2（PROTOCOL_ERROR）で、説明は空。 */
const DISCONNECT = Buffer.from("00000014" + "06" + "01" + "00000002" + "00000000" + "00000000" + "000000000000", "hex");

const dir = mkdtempSync(join(tmpdir(), "herdr-hub-"));
const hcLog = join(dir, "hc.log");
const hostKey = makeKey(dir, "host");
const ecdsaHostKey = makeKey(dir, "host-ecdsa", "ecdsa");
const otherKey = makeKey(dir, "other");
const loginKey = makeKey(dir, "login");

const running: { stop(): void }[] = [];
const keep = <T extends { stop(): void }>(server: T): T => {
  running.push(server);
  return server;
};

const lines: Line[] = [];
const keepLine = async (opening: Promise<Line>): Promise<Line> => {
  const line = keep(await opening);
  lines.push(line);
  return line;
};
const accepted = () => lines.reduce((sum, line) => sum + line.accepted, 0);
const connected = () => lines.reduce((sum, line) => sum + line.open, 0);

let sshd: Sshd;
let ecdsaSshd: Sshd;
let oneTrySshd: Sshd;
let rekeyingSshd: Sshd;
/** `sshd` への回線。 */
let box: Line;
let vars: Vars;
let hub: TestHarness;
let origin: string;

const web = join(dir, "web");

const impostorLogins: string[] = [];

/** 設定と同じ公開鍵を見せるが、その秘密鍵を持っていないサーバー。 */
function impostor(): Promise<Line> {
  const shown = ssh2.utils.parseKey(hostKey.privateKey);
  const held = ssh2.utils.parseKey(otherKey.privateKey);
  if (shown instanceof Error || held instanceof Error) throw new Error("鍵を読めない");
  shown.sign = (data, algorithm) => held.sign(data, algorithm);
  const server = new ssh2.Server({ hostKeys: [{ key: shown as never }] }, (client) => {
    client.on("error", () => {});
    client.on("authentication", (login) => {
      impostorLogins.push(login.method);
      login.reject();
    });
  });
  return Line.serve((socket) => server.injectSocket(socket));
}

/** 設定のホスト鍵を持っていて、ログインの途中で回線ごと消えるサーバー。 */
function vanishing(): Promise<Line> {
  return Line.serve((socket) => {
    const server = new ssh2.Server({ hostKeys: [hostKey.privateKey] }, (client) => {
      client.on("error", () => {});
      client.on("authentication", () => socket.destroy());
    });
    server.injectSocket(socket);
  });
}

/** ブラウザの代わり。画面と同じように、開いたらすぐに hello をバイナリで送る。 */
async function open(machine: string, ...messages: string[]) {
  const response = await hub.fetch(`/ws/${machine}`, { headers: { ...UPGRADE, Origin: origin } });
  const socket = response.webSocket;
  if (!socket) throw new Error(`WebSocket にならない: ${response.status} ${await response.text()}`);
  const received: Buffer[] = [];
  let closed: { code: number; reason: string } | null = null;
  socket.addEventListener("message", ({ data }) => {
    if (typeof data === "string") throw new Error("バイナリではない");
    received.push(Buffer.from(data));
  });
  socket.addEventListener("close", ({ code, reason }) => {
    closed = { code, reason };
  });
  socket.accept();
  const send = (message: string | Buffer<ArrayBuffer>) => socket.send(Buffer.from(message));
  for (const message of [HELLO, ...messages]) send(message);
  return {
    send,
    close: () => socket.close(),
    received: () => Buffer.concat(received),
    text: () => Buffer.concat(received).toString(),
    async closed(timeoutMs?: number) {
      await waitFor("WebSocket が閉じる", () => closed !== null, timeoutMs);
      return closed;
    },
  };
}

/** つないで、hello の返事が届くまで待つ。 */
async function openBox() {
  const browser = await open("box");
  await waitFor("hello の返事が届く", () => browser.text() === HELLO_REPLY);
  return browser;
}

/** `act` のあと少し待っても、どのマシンにもつながっていないことを確かめる。 */
async function withoutSsh(act: () => Promise<void>): Promise<void> {
  const before = accepted();
  await act();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(accepted()).toBe(before);
}

beforeAll(async () => {
  writeFileSync(hcLog, "");
  // 同じ名前の画面のファイルがあっても、/api と /ws は Worker に届く。
  for (const path of ["web/api", "web/ws"]) mkdirSync(join(dir, path), { recursive: true });
  for (const path of ["index.html", "api/machines", "ws/box"]) writeFileSync(join(dir, "web", path), `file: ${path}`);

  const command = [process.execPath, join(import.meta.dirname, "testing/fake-hc.mjs"), hcLog];
  sshd = keep(await startSshd({ dir, name: "sshd", hostKeys: [ecdsaHostKey, hostKey], login: loginKey, command }));
  ecdsaSshd = keep(await startSshd({ dir, name: "ecdsa", hostKeys: [ecdsaHostKey], login: loginKey, command }));
  const strict = { dir, name: "one-try", hostKeys: [hostKey], login: otherKey, command, config: ["MaxAuthTries 1"] };
  oneTrySshd = keep(await startSshd(strict));
  const rekeying = { dir, name: "rekeying", hostKeys: [hostKey], login: loginKey, command, config: ["RekeyLimit 1M"] };
  rekeyingSshd = keep(await startSshd(rekeying));
  box = await keepLine(Line.to(sshd.port));
  const ecdsaOnly = await keepLine(Line.to(ecdsaSshd.port));
  const oneTry = await keepLine(Line.to(oneTrySshd.port));
  const rekey = await keepLine(Line.to(rekeyingSshd.port));
  const fake = await keepLine(impostor());
  const rush = await keepLine(rushing(otherKey, loginKey));
  const vanish = await keepLine(vanishing());
  const silent = await keepLine(Line.serve((socket) => void socket.resume()));
  const refuse = await keepLine(
    Line.serve((socket) => void socket.resume().write(Buffer.concat([Buffer.from("SSH-2.0-refuse\r\n"), DISCONNECT]))),
  );
  const stuck = await keepLine(Line.serve((socket) => void socket.resume().write("SSH-2.0-stuck\r\n")));

  const machine = { user: userInfo().username, hostKey: hostKey.publicKey };
  vars = {
    MACHINES: {
      box: { ...machine, address: `127.0.0.1:${box.port}` },
      "changed-key": { ...machine, address: `127.0.0.1:${box.port}`, hostKey: otherKey.publicKey },
      "ecdsa-only": { ...machine, address: `127.0.0.1:${ecdsaOnly.port}` },
      impostor: { ...machine, address: `127.0.0.1:${fake.port}` },
      rushing: { ...machine, address: `127.0.0.1:${rush.port}` },
      "other-user": { ...machine, address: `127.0.0.1:${box.port}`, user: "no-such-user" },
      "one-try": { ...machine, address: `127.0.0.1:${oneTry.port}` },
      vanishing: { ...machine, address: `127.0.0.1:${vanish.port}` },
      rekeying: { ...machine, address: `127.0.0.1:${rekey.port}` },
      "refuses-handshake": { ...machine, address: `127.0.0.1:${refuse.port}` },
      closed: { ...machine, address: `127.0.0.1:${await unusedPort()}` },
      silent: { ...machine, address: `127.0.0.1:${silent.port}` },
      stuck: { ...machine, address: `127.0.0.1:${stuck.port}` },
    },
    SSH_KEY: loginKey.privateKey,
  };
  ({ hub, origin } = keep(await startHub({ vars, web, main: "src/hub/testing/entry.ts" })));
}, 60_000);

afterEach(async () => {
  await waitFor("マシンとの接続がすべて閉じる", () => connected() === 0, 5_000);
});

afterAll(() => {
  for (const server of running.reverse()) server.stop();
  rmSync(dir, { recursive: true, force: true });
});

describe("手元の入口", () => {
  const evil = "http://evil.example";
  test.each([
    ["ほかのページの WebSocket", "/ws/box", { ...UPGRADE, Origin: evil }],
    ["Origin のない WebSocket", "/ws/box", UPGRADE],
    ["ポートだけが違うページの WebSocket", "/ws/box", { ...UPGRADE, Origin: "http://127.0.0.1:1" }],
    ["ほかのページの GET", "/api/machines", { Origin: evil }],
    ["自分の名前を 127.0.0.1 に向けたページの WebSocket", `${evil}/ws/box`, { ...UPGRADE, Origin: evil }],
    ["自分の名前を 127.0.0.1 に向けたページの GET", `${evil}/api/machines`, {}],
    ["ほかのページが画像などとして読む GET", "/api/machines", { "Sec-Fetch-Site": "cross-site" }],
  ])("%sを 403 で断る", (_, path, headers) =>
    withoutSsh(async () => {
      expect((await hub.fetch(path, { headers })).status).toBe(403);
    }),
  );

  /** `hub.fetch` は MF-Original-URL を自分で付けるので、それを付けてくる相手は、HTTP をじかに送って確かめる。 */
  const forge = (path: string, headers: Record<string, string>): Promise<number | undefined> =>
    new Promise((resolve, reject) => {
      const { hostname, port } = new URL(origin);
      request({ hostname, port, path, headers: { "MF-Original-URL": origin + path, ...headers } })
        .on("response", (response) => resolve(response.resume().statusCode))
        .on("upgrade", (response, socket) => resolve((socket.destroy(), response.statusCode)))
        .on("error", reject)
        .end();
    });
  const handshake = { "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": randomBytes(16).toString("base64") };
  const outside = { Host: "leak.example", "CF-Connecting-IP": "203.0.113.1" };

  test("自分の名前を 127.0.0.1 に向けたページの GET を、MF-Original-URL が付いていても 403 で断る", async () => {
    // ブラウザは、127.0.0.1 と localhost のほかの http の URL には、Sec-Fetch-Site を付けない。
    expect(await forge("/api/machines", { Host: "evil.example" })).toBe(403);
  });

  test("間違えて公開したとき、外からの GET を、MF-Original-URL が付いていても 403 で断る", async () => {
    expect(await forge("/api/machines", { ...outside, ...SAME_ORIGIN })).toBe(403);
  });

  test("間違えて公開したとき、外からの WebSocket を、MF-Original-URL が付いていても 403 で断る", () =>
    withoutSsh(async () => {
      const headers = { ...UPGRADE, Connection: "Upgrade", ...handshake, Origin: origin };
      expect(await forge("/ws/box", { ...outside, ...headers })).toBe(403);
    }));
});

describe("経路", () => {
  test("/api/machines は、設定の順に名前だけを返す", async () => {
    expect(await (await hub.fetch("/api/machines", { headers: SAME_ORIGIN })).json()).toEqual({
      machines: Object.keys(vars.MACHINES ?? {}),
    });
  });

  test.each([
    ["設定にない名前", "/ws/unknown", UPGRADE, 404],
    ["オブジェクトがもともと持つ名前", "/ws/constructor", UPGRADE, 404],
    ["空の名前", "/ws/", UPGRADE, 404],
    ["名前のあとに続きがあるもの", "/ws/box/x", UPGRADE, 404],
    ["WebSocket でないもの", "/ws/box", {}, 426],
  ])("%sは、つながずに断る", (_, path, headers, status) =>
    withoutSsh(async () => {
      expect((await hub.fetch(path, { headers: { ...headers, Origin: origin } })).status).toBe(status);
    }),
  );
});

describe("設定", () => {
  test("wrangler.example.jsonc の例は、そのまま読める", () => {
    expect([...readConfig({ ...example.vars, SSH_KEY: "key" }).machines.keys()]).toEqual(["box"]);
    expect(readGateConfig({ ...example.vars, TOTP_SECRET: "A".repeat(32) }).issuer).toBe("https://example.cloudflareaccess.com");
  });

  test("wrangler.example.jsonc は、Access をかける独自ドメインにだけ出す", () => {
    const { routes, workers_dev, preview_urls } = example;
    expect({ routes, workers_dev, preview_urls }).toEqual({
      routes: [{ pattern: "hub.example.com", custom_domain: true }],
      workers_dev: false,
      preview_urls: false,
    });
  });

  /** 開いてから、Hub の設定のせいだと伝えて閉じる。 */
  async function expectMisconfigured(broken: LocalHub, place: RegExp): Promise<void> {
    await withoutSsh(async () => {
      const response = await broken.hub.fetch("/ws/box", { headers: { ...UPGRADE, Origin: broken.origin } });
      let code = 0;
      response.webSocket?.addEventListener("close", (event) => {
        code = event.code;
      });
      response.webSocket?.accept();
      await waitFor("閉じる", () => code !== 0);
      expect(code).toBe(4004);
    });
    expect(broken.hub.getLogs().map(({ message }) => message).join("\n")).toMatch(place);
  }

  const cut = { address: "192.0.2.1:22", user: "me", hostKey: "ssh-ed25519 AAAA" };
  test.each<[string, (vars: Vars) => Vars, string]>([
    ["ホスト鍵が途中で切れている", (vars) => ({ ...vars, MACHINES: { box: cut } }), "MACHINES.box.hostKey"],
    ["SSH_KEY がない", ({ MACHINES }) => (MACHINES === undefined ? {} : { MACHINES }), "SSH_KEY"],
  ])("%sなら、つながずに、場所を書いた 500 を返す", async (_, change, place) => {
    const broken = keep(await startHub({ vars: change(vars), web, main: "src/hub/dev.ts" }));
    await withoutSsh(async () => {
      const response = await broken.hub.fetch("/ws/box", { headers: { ...UPGRADE, Origin: broken.origin } });
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ reason: "misconfigured", problem: expect.stringContaining(place) });
    });
  });

  test.each([
    ["公開鍵", () => loginKey.publicKey],
    ["鍵でない", () => "key"],
  ])("SSH_KEY が%sなら、つながずに、設定のせいだと伝えて閉じる", async (_, sshKey) => {
    const broken = keep(await startHub({ vars: { ...vars, SSH_KEY: sshKey() }, web, main: "src/hub/dev.ts" }));
    await expectMisconfigured(broken, /SSH_KEY secret can't be read as a private key/);
  });

  test("MESH のバインディングがなければ、つながずに、設定のせいだと伝えて閉じる", async () => {
    const broken = keep(await startHub({ vars, web, main: "src/hub/dev.ts", mesh: false }));
    await expectMisconfigured(broken, /vpc_networks.*MESH/);
  });
});

describe("中継", () => {
  test("開いてすぐに送ったものが hc connect に順に届き、hello の返事が返る", async () => {
    const browser = await open("box", "one ", "two ", "three");
    await waitFor("返事が届く", () => browser.text().endsWith("three"));
    expect(browser.text()).toBe(`${HELLO_REPLY}one two three`);
    expect(readFileSync(hcLog, "utf8")).toContain("start: hc connect\n");
    browser.close();
  });

  const roundTrip = async (machine: string) => {
    const browser = await open(machine);
    const bytes = randomBytes(5 * 1024 * 1024);
    for (let at = 0; at < bytes.length; at += 70_001) browser.send(bytes.subarray(at, at + 70_001));
    await waitFor("すべて返る", () => browser.received().length >= HELLO_REPLY.length + bytes.length);
    expect(browser.received().subarray(HELLO_REPLY.length).equals(bytes)).toBe(true);
    browser.close();
  };

  test("5 MiB のバイナリが、両方向とも変わらずに通る", () => roundTrip("box"));

  test("途中で sshd が鍵を何度も取り替えても、変わらずに通る", async () => {
    await roundTrip("rekeying");
    expect(rekeyingSshd.log().match(/SSH2_MSG_KEXINIT received/g)?.length).toBeGreaterThan(5);
  });

  test("何本もの接続を同時に使っても、混ざらない", async () => {
    const names = ["a", "b", "c", "d"];
    const browsers = await Promise.all(names.map((name) => open("box", name)));
    await waitFor("すべて返る", () => browsers.every(({ text }) => text().length > HELLO_REPLY.length));
    expect(browsers.map(({ text }) => text())).toEqual(names.map((name) => HELLO_REPLY + name));
    for (const { close } of browsers) close();
  });
});

describe("SSH の方式", () => {
  /** つないでいる間に、sshd のログに増えたもの。 */
  const connecting = async () => {
    const before = sshd.log().length;
    const browser = await openBox();
    browser.close();
    return sshd.log().slice(before);
  };
  /** そのうち、Hub が差し出したもの。 */
  const offered = async (kind: string) => {
    const proposal = (await connecting()).split("peer client KEXINIT proposal")[1];
    return new RegExp(`${kind}: (\\S*)`).exec(proposal ?? "")?.[1];
  };

  test.each([
    ["ciphers ctos", "aes128-gcm@openssh.com,aes256-gcm@openssh.com"],
    ["ciphers stoc", "aes128-gcm@openssh.com,aes256-gcm@openssh.com"],
    ["MACs ctos", "hmac-sha2-256-etm@openssh.com,hmac-sha2-512-etm@openssh.com"],
    ["MACs stoc", "hmac-sha2-256-etm@openssh.com,hmac-sha2-512-etm@openssh.com"],
    ["compression ctos", "none"],
    ["compression stoc", "none"],
  ])("%s に %s だけを差し出す", async (kind, algorithms) => {
    expect(await offered(kind)).toBe(algorithms);
  });

  test("鍵交換には curve25519 を使い、素数を相手が決める方式は差し出さない", async () => {
    expect(await connecting()).toMatch(/kex: algorithm: curve25519-sha256/);
    const kex = (await offered("KEX algorithms"))?.split(",");
    expect(kex).toContain("curve25519-sha256");
    expect(kex?.filter((name) => name.includes("group-exchange"))).toEqual([]);
  });
});

describe("ホスト鍵", () => {
  test("合っていれば、ログインの試みが sshd に届く", async () => {
    const before = sshd.log().length;
    const browser = await openBox();
    expect(sshd.log().slice(before)).toMatch(LOGIN_ATTEMPT);
    browser.close();
  });

  test("設定と違えば、ログインを試みずに 4001 で閉じる", async () => {
    const before = sshd.log().length;
    const browser = await open("changed-key");
    expect(await browser.closed()).toEqual({ code: 4001, reason: "The host key doesn't match the configuration" });
    await waitFor("sshd が切れたことに気づく", () =>
      /Received disconnect|Connection (closed|reset) by/.test(sshd.log().slice(before)),
    );
    expect(sshd.log().slice(before)).toContain("SSH2_MSG_KEXINIT received");
    expect(sshd.log().slice(before)).not.toMatch(LOGIN_ATTEMPT);
  });

  test("マシンが ssh-ed25519 の鍵を持っていなければ、ログインを試みずに 4001 で閉じる", async () => {
    const browser = await open("ecdsa-only");
    expect(await browser.closed()).toMatchObject({ code: 4001 });
    await waitFor("sshd が断る", () => ecdsaSshd.log().includes("no matching host key type found"));
    expect(ecdsaSshd.log()).not.toMatch(LOGIN_ATTEMPT);
  });

  test("同じ公開鍵を見せても秘密鍵を持っていなければ、ログインを試みずに 4001 で閉じる", async () => {
    const browser = await open("impostor");
    expect(await browser.closed()).toMatchObject({ code: 4001 });
    expect(impostorLogins).toEqual([]);
  });

  test("違う鍵と、ログインが通るところまでを 1 度に送ってきても、4001 で閉じる", async () => {
    const browser = await open("rushing");
    expect(await browser.closed()).toMatchObject({ code: 4001 });
  });
});

describe("終わり方", () => {
  test("ログインを断られたら 4002 で閉じる", async () => {
    const before = sshd.log().length;
    const browser = await open("other-user");
    expect(await browser.closed()).toEqual({ code: 4002, reason: "SSH login was refused" });
    expect(sshd.log().slice(before)).toMatch(LOGIN_ATTEMPT);
  });

  test("sshd が、ログインを断る返事の代わりに SSH を切っても、4002 で閉じる", async () => {
    const browser = await open("one-try");
    expect(await browser.closed()).toEqual({ code: 4002, reason: "SSH login was refused" });
    await waitFor("sshd のログに出る", () => oneTrySshd.log().includes("Too many authentication failures"));
  });

  test("ホスト鍵を確かめる前に相手が SSH を切ったら、4002 ではなく 1011 で閉じる", async () => {
    const browser = await open("refuses-handshake");
    expect(await browser.closed()).toEqual({ code: 1011, reason: "The connection to the machine dropped" });
  });

  test("ログインの途中で回線が切れただけなら、4002 ではなく 1011 で閉じる", async () => {
    const browser = await open("vanishing");
    expect(await browser.closed()).toEqual({ code: 1011, reason: "The connection to the machine dropped" });
  });

  test("マシンに届かなければ 4003 で閉じる", async () => {
    const browser = await open("closed");
    expect(await browser.closed()).toEqual({ code: 4003, reason: "Can't reach the machine" });
  });

  test("hc connect が終わったら、残りの出力を届けてから 1000 で閉じ、SSH も切る", async () => {
    const browser = await openBox();
    browser.send("exit 0");
    expect(await browser.closed()).toEqual({ code: 1000, reason: "The machine side ended" });
    expect(browser.text()).toBe(`${HELLO_REPLY}bye`);
    await waitFor("SSH が切れる", () => box.open === 0);
  });

  test("hc connect が失敗で終わったら 1011 で閉じる", async () => {
    const browser = await openBox();
    browser.send("exit 3");
    expect(await browser.closed()).toEqual({ code: 1011, reason: "The connection to the machine dropped" });
  });

  test("使っている途中で SSH が切れたら 1011 で閉じる", async () => {
    const browser = await openBox();
    box.cut();
    expect(await browser.closed()).toEqual({ code: 1011, reason: "The connection to the machine dropped" });
  });

  // 急いで切ると、数十回に 1 回だけ失われる。くり返して確かめる。
  test("ブラウザが閉じたら、その前に送ったものを届けてから SSH を切り、hc connect も終わる", { timeout: 30_000 }, async () => {
    for (let i = 0; i < 30; i++) {
      const browser = await openBox();
      writeFileSync(hcLog, "");
      browser.send(`note last words ${i}`);
      browser.close();
      await waitFor("SSH が切れる", () => box.open === 0);
      await waitFor("hc connect が終わる", () => readFileSync(hcLog, "utf8").includes("stdin ended"));
      expect(readFileSync(hcLog, "utf8")).toBe(`note last words ${i}\nstdin ended\n`);
    }
  });

  test("ブラウザが閉じるあいさつなしで消えても、SSH を切る", async () => {
    const before = sshd.log().length;
    const { host, hostname, port } = new URL(origin);
    const browser = connect(Number(port), hostname);
    browser.write(
      [
        "GET /ws/box HTTP/1.1",
        `Host: ${host}`,
        `Origin: ${origin}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Version: 13",
        `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`,
        "\r\n",
      ].join("\r\n"),
    );
    await waitFor("ログインする", () => sshd.log().slice(before).includes("Accepted publickey"));
    browser.resetAndDestroy();
    await waitFor("SSH が切れる", () => box.open === 0);
  });

  test("SSH の握手の途中でブラウザが閉じたら、すぐに切る", async () => {
    const browser = await open("stuck");
    await waitFor("つなぎ始める", () => connected() === 1);
    browser.close();
    await waitFor("切れる", () => connected() === 0, 1_000);
  });
});

// 時間切れと合図を待つので、3 分ほどかかる。`npm run test:slow` で動かす。
describe.runIf(process.env.HUB_SLOW_TESTS)("時間切れと合図", () => {
  test("つながっても何も返さないマシンは、15 秒で 4003 にする", { timeout: 30_000 }, async () => {
    const start = Date.now();
    const browser = await open("silent");
    expect(await browser.closed(20_000)).toMatchObject({ code: 4003 });
    expect(Date.now() - start).toBeGreaterThan(14_000);
  });

  test("握手の途中で止まったマシンは、15 秒で 1011 にする", { timeout: 30_000 }, async () => {
    const browser = await open("stuck");
    expect(await browser.closed(20_000)).toMatchObject({ code: 1011 });
  });

  test("何も流れなくなった回線は、合図に返事がないので、1 分で 1011 にする", { timeout: 100_000 }, async () => {
    const browser = await openBox();
    const start = Date.now();
    box.freeze();
    expect(await browser.closed(90_000)).toMatchObject({ code: 1011 });
    expect(Date.now() - start).toBeLessThan(70_000);
    box.cut();
  });

  test("使っていないだけの接続は、1 分を過ぎても切らない", { timeout: 100_000 }, async () => {
    const browser = await openBox();
    await new Promise((resolve) => setTimeout(resolve, 75_000));
    browser.send("still here");
    await waitFor("返事が届く", () => browser.text() === `${HELLO_REPLY}still here`);
    browser.close();
  });
});

test("ここまでの Hub のログに、捕まえていない例外も秘密鍵もない", () => {
  const log = hub.getLogs().map(({ level, message }) => `${level}: ${message}`);
  expect(log).toContain("warn: The host key doesn't match the configuration (4001): Host denied (verification failed)");
  expect(log.join("\n")).not.toMatch(/uncaught|unhandled/i);
  for (const line of loginKey.privateKey.trim().split("\n")) expect(log.join("\n")).not.toContain(line);
});
