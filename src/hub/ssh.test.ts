// ssh2 の中で起きることは workerd の外から見えないので、Node から同じコードを偽のサーバーにつないで確かめる。
import { mkdtempSync, rmSync } from "node:fs";
import { connect as tcpConnect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import ssh2, { type ParsedKey } from "ssh2";
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ConfigError } from "./config.ts";
import { pipe } from "./pipe.ts";
import { type Login, prepareHcConnect } from "./ssh.ts";
import { readKey, rushing, swapping, tampering } from "./testing/fake-sshd.ts";
import { Line, makeKey, waitFor } from "./testing/local-ssh.ts";

const dir = mkdtempSync(join(tmpdir(), "herdr-ssh-"));
const hostKey = makeKey(dir, "host");
const otherKey = makeKey(dir, "other");
const loginKey = makeKey(dir, "login");

const lines: Line[] = [];
const keep = async (opening: Promise<Line>): Promise<Line> => {
  const line = await opening;
  lines.push(line);
  return line;
};

/** Workers VPC の代わりに、Node の TCP で `line` につなぐ。`stalled` の間は、相手が読まないので、書き終わらない。 */
function meshTo(line: Line) {
  const state = { stalled: false };
  const mesh = {
    connect() {
      const socket = tcpConnect(line.port, "127.0.0.1");
      const done = () => (state.stalled ? new Promise<void>(() => {}) : undefined);
      const writer = Writable.toWeb(socket).getWriter();
      const writable = new WritableStream({
        write: (chunk) => done() ?? writer.write(chunk),
        close: () => done() ?? writer.close(),
      });
      return { readable: Readable.toWeb(socket), writable, close: async () => void socket.destroy() };
    },
  };
  return { state, mesh: mesh as unknown as Login["mesh"] };
}

const machine = { name: "box", address: "box:22", user: "me", hostKey: readKey(hostKey.publicKey).getPublicSSH() };

/** 設定のホスト鍵を `hostKey` にしてつなぎ、ブラウザに返すコードを待つ。 */
async function closeCode(mesh: Login["mesh"]): Promise<number> {
  const dial = await prepareHcConnect({ machine, sshKey: loginKey.privateKey, mesh });
  return new Promise((resolve) => {
    pipe({ addEventListener: () => {}, send: () => {}, close: (code) => resolve(code ?? 0) }, dial);
  });
}

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const line of lines.splice(0)) line.stop();
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("SSH_KEY", () => {
  const ecdsaKey = makeKey(dir, "login-ecdsa", "ecdsa");
  /** 鍵のファイルの中身を `damage` で壊す。 */
  const broken = ({ privateKey }: typeof loginKey, damage: (body: Buffer) => void) => {
    const lines = privateKey.trim().split("\n");
    const body = Buffer.from(lines.slice(1, -1).join(""), "base64");
    damage(body);
    return [lines[0], body.toString("base64"), lines.at(-1)].join("\n");
  };

  test.each([
    // 鍵の数は、"openssh-key-v1" と終わりの 0、"none" が 2 つ、空の設定のあとにある。
    ["鍵の数が 0（ssh2 は undefined を返す）", broken(loginKey, (body) => body.writeUInt32BE(0, 35))],
    // 最後の "nistp256" は秘密鍵の部分にあり、前の 4 バイトがその長さ、あとの 4 バイトが公開鍵の長さ。
    ["公開鍵の長さが 0（ssh2 は例外を出す）", broken(ecdsaKey, (body) => body.fill(0, 182, 198))],
  ])("%sなら、つなぐ前に ConfigError になる", async (_, sshKey) => {
    const connect = vi.fn();
    await expect(prepareHcConnect({ machine, sshKey, mesh: { connect } })).rejects.toThrow(ConfigError);
    expect(connect).not.toHaveBeenCalled();
  });
});

test("マシンの側から切れたあとに、タイマーを残さない", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const line = await keep(Line.serve((socket) => void socket.end("SSH-2.0-gone\r\n")));
    expect(await closeCode(meshTo(line).mesh)).toBe(1011);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

describe("ホスト鍵の持ち主だと示せなかったとき", () => {
  // 種類の名前は、ホスト鍵と署名のそれぞれの先頭にあり、その前の 4 バイトは名前の長さ。
  const type = "ssh-ed25519";
  test.each<[string, (reply: Buffer) => void]>([
    ["ホスト鍵の種類が、取り決めと違う", (reply) => reply.write("x", reply.indexOf(type))],
    ["ホスト鍵の種類が読めない", (reply) => reply.writeUInt32BE(1000, reply.indexOf(type) - 4)],
    ["署名の種類が、取り決めと違う", (reply) => reply.write("x", reply.lastIndexOf(type))],
    ["署名の種類が読めない", (reply) => reply.writeUInt32BE(1000, reply.lastIndexOf(type) - 4)],
    ["署名の中身が読めない", (reply) => reply.writeUInt32BE(1000, reply.lastIndexOf(type) + type.length)],
    ["署名が空", (reply) => reply.writeUInt32BE(0, reply.lastIndexOf(type) + type.length)],
    ["署名が違う", (reply) => reply.writeUInt32BE(0, reply.lastIndexOf(type) + type.length + 4)],
  ])("%sなら、4001 で閉じる", async (_, tamper) => {
    const line = await keep(tampering(hostKey, tamper));
    expect(await closeCode(meshTo(line).mesh)).toBe(4001);
  });
});

describe("ホスト鍵を断ったあと", () => {
  /** ログインの秘密鍵で署名した数と、コマンドを頼んだ数。 */
  async function reached(shown: typeof hostKey) {
    const sign = vi.spyOn(Object.getPrototypeOf(readKey(loginKey.privateKey)), "sign");
    const exec = vi.spyOn(ssh2.Client.prototype, "exec");
    const line = await keep(rushing(shown, loginKey));
    const code = await closeCode(meshTo(line).mesh);
    await waitFor("回線が閉じる", () => line.open === 0);
    const loginPublic = readKey(loginKey.publicKey).getPublicSSH();
    const signed = (sign.mock.contexts as ParsedKey[]).filter((key) => key.getPublicSSH().equals(loginPublic));
    return { code, signed: signed.length, exec: exec.mock.calls.length };
  }

  test("同じかたまりで届いた続きを読まず、秘密鍵で署名もコマンドの実行もしない", async () => {
    expect(await reached(otherKey)).toEqual({ code: 4001, signed: 0, exec: 0 });
  });

  test("同じものでも、設定のホスト鍵なら、署名とコマンドまで進む", async () => {
    expect(await reached(hostKey)).toMatchObject({ signed: 1, exec: 1 });
  });

  test("使っている途中の鍵の取り替えで違う鍵を見せられたら、相手が読まなくても、すぐに切る", async () => {
    const line = await keep(swapping(hostKey, otherKey));
    const { state, mesh } = meshTo(line);
    vi.mocked(console.warn).mockImplementation(() => {
      state.stalled = true;
    });
    expect(await closeCode(mesh)).toBe(4001);
    await waitFor("回線が閉じる", () => line.open === 0, 500);
  });
});
