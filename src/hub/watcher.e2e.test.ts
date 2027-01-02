// workerd の中で、Cron から、本物の sshd、Web Push の送信までを通す。代わりにするのは、herdr-core とプッシュサービスだけ。
import { createDecipheriv, createECDH, generateKeyPairSync, hkdfSync, randomBytes, verify } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { type LocalHub, startHub } from "./testing/local-hub.ts";
import { makeKey, type Sshd, startSshd } from "./testing/local-ssh.ts";

const ENDPOINT = "https://web.push.apple.com/abc";
const dir = mkdtempSync(join(tmpdir(), "herdr-watcher-"));
const state = join(dir, "state.json");
const log = join(dir, "methods.log");
const received: { headers: IncomingHttpHeaders; body: Buffer }[] = [];
const collector = createServer(async (request, response) => {
  received.push({ headers: request.headers, body: Buffer.concat(await request.toArray()) });
  response.writeHead(201).end();
});
const signing = generateKeyPairSync("ec", { namedCurve: "P-256" });
const browser = createECDH("prime256v1");
const auth = randomBytes(16);
let sshd: Sshd;
let hub: LocalHub;

beforeAll(async () => {
  browser.generateKeys();
  const web = join(dir, "web");
  mkdirSync(web);
  writeFileSync(join(web, "index.html"), "");
  writeFileSync(log, "");
  await new Promise<void>((resolve) => collector.listen(0, "127.0.0.1", resolve));
  const hostKey = makeKey(dir, "host");
  const login = makeKey(dir, "login");
  const command = [process.execPath, join(import.meta.dirname, "testing/fake-core.ts"), state, log];
  sshd = await startSshd({ dir, name: "box", hostKeys: [hostKey], login, command });
  hub = await startHub({
    web,
    main: "src/hub/testing/push-entry.ts",
    vars: {
      ACCESS_TEAM_DOMAIN: "example.cloudflareaccess.com",
      ACCESS_AUD: "a".repeat(64),
      TOTP_SECRET: "A".repeat(32),
      SSH_KEY: login.privateKey,
      VAPID_PRIVATE_KEY: JSON.stringify(signing.privateKey.export({ format: "jwk" })),
      COLLECTOR: `http://127.0.0.1:${(collector.address() as AddressInfo).port}/`,
      MACHINES: { box: { address: `127.0.0.1:${sshd.port}`, user: userInfo().username, hostKey: hostKey.publicKey } },
    },
  });
}, 60_000);
afterAll(() => {
  hub?.stop();
  sshd?.stop();
  collector.close();
  rmSync(dir, { recursive: true, force: true });
});

/** core にある、たった 1 つの端末。中身の文は、どれも通知に出てはいけない。 */
function put(word: string, changedAt: number) {
  const terminal = {
    address: "t1",
    name: "SECRET",
    title: "SECRET",
    cwd: "/work/project",
    argv: ["SECRET"],
    foreground: null,
    state: "live",
    status: { state: word, msg: "SECRET", app: null },
    status_ms: changedAt,
    turn: 1,
    parent: null,
    labels: {},
    cols: 80,
    rows: 24,
  };
  const root = { id: "p", type: "block", content: { terminal: "t1" } };
  const layout = { spaces: [{ id: "s", name: "", folder: "", tabs: [{ id: "tab", name: "", root }] }] };
  writeFileSync(state, JSON.stringify({ terminals: [terminal], layout }));
}

/** 受け取ったブラウザがするとおりに開ける（RFC 8291）。 */
function open(body: Buffer): string {
  const salt = body.subarray(0, 16);
  const sender = body.subarray(21, 86);
  const derive = (material: Buffer, salt: Buffer, info: string | Buffer, length: number) =>
    Buffer.from(hkdfSync("sha256", material, salt, info, length));
  const info = Buffer.concat([Buffer.from("WebPush: info\0"), browser.getPublicKey(), sender]);
  const material = derive(browser.computeSecret(sender), auth, info, 32);
  const key = derive(material, salt, "Content-Encoding: aes128gcm\0", 16);
  const decipher = createDecipheriv("aes-128-gcm", key, derive(material, salt, "Content-Encoding: nonce\0", 12));
  decipher.setAuthTag(body.subarray(-16));
  const plain = Buffer.concat([decipher.update(body.subarray(86, -16)), decipher.final()]);
  expect(plain.at(-1)).toBe(2);
  return plain.subarray(0, -1).toString();
}

test("待ち始めた端末を、署名と暗号を付けて 1 度だけ知らせる。購読がなければ、マシンにつながない", async () => {
  const worker = hub.hub.getWorker();
  const poll = () => worker.scheduled({ cron: "* * * * *", scheduledTime: new Date() });
  put("working", 1);
  await poll();
  expect(readFileSync(log, "utf8")).toBe("");

  const gate = await worker.getDurableObjectStorage("GATE", { name: "gate" });
  const push = {
    endpoint: ENDPOINT,
    p256dh: browser.getPublicKey().toString("base64url"),
    auth: auth.toString("base64url"),
    origin: "https://hub.example.com",
    blocked: true,
    done: false,
    since: { blocked: 0, done: 0 },
  };
  await gate.exec(
    "INSERT INTO registrations (token_hash, subject, expires_at, id, push) VALUES ('hash', 'me', ?, 'id', ?)",
    Date.now() + 60_000_000,
    JSON.stringify(push),
  );
  await poll();
  expect(received).toHaveLength(0);
  put("blocked", 2);
  await poll();
  await poll();
  expect(received).toHaveLength(1);
  // 見回りが頼んでよいのは、読むことだけ。
  expect(new Set(readFileSync(log, "utf8").trim().split("\n"))).toEqual(new Set(["terminal.list", "machine.list", "doc.get"]));

  const [{ headers, body }] = received as [(typeof received)[0]];
  expect(headers["x-endpoint"]).toBe(ENDPOINT);
  expect(JSON.parse(open(body))).toEqual({ machine: "box", address: "t1", title: "project", body: "Waiting for input" });
  const [, token = "", key] = /^vapid t=(.+), k=(.+)$/.exec(headers.authorization ?? "") ?? [];
  const [header, claims = "", signature = ""] = token.split(".");
  const signed = { key: signing.publicKey, dsaEncoding: "ieee-p1363" } as const;
  expect(verify("sha256", Buffer.from(`${header}.${claims}`), signed, Buffer.from(signature, "base64url"))).toBe(true);
  expect(JSON.parse(Buffer.from(claims, "base64url").toString())).toMatchObject({ aud: "https://web.push.apple.com", sub: push.origin });
  expect(Buffer.from(key ?? "", "base64url")).toHaveLength(65);
}, 60_000);
