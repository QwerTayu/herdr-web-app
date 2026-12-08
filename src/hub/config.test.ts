import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { ConfigError, readConfig, readGateConfig } from "./config.ts";

/** wrangler.example.jsonc の vars。書き換えずに使えないことを、ここで確かめる。 */
const EXAMPLE = JSON.parse(
  readFileSync(new URL("../../wrangler.example.jsonc", import.meta.url).pathname, "utf8").replace(/^\s*\/\/.*$/gm, ""),
).vars;

/** 鍵の中身は 0 から 31 までの並び。 */
const ED25519 = "AAAAC3NzaC1lZDI1NTE5AAAAIAABAgMEBQYHCAkKCwwNDg8QERITFBUWFxgZGhscHR4f";
const RSA = "AAAAB3NzaC1yc2EAAAADAQABAAAAAwECAw==";
const BOX = { address: "box.example.com:22", user: "me", hostKey: `ssh-ed25519 ${ED25519}` };

const read = (machines: unknown) => readConfig({ MACHINES: machines, SSH_KEY: "key" });

describe("readConfig", () => {
  test("マシンを書いた順に並べ、ホスト鍵をバイト列に直す", () => {
    const { machines, sshKey } = read({ zeta: BOX, alpha: { ...BOX, address: "box.example.com:2222" } });
    expect([...machines.keys()]).toEqual(["zeta", "alpha"]);
    expect(machines.get("alpha")).toEqual({
      name: "alpha",
      address: "box.example.com:2222",
      user: "me",
      hostKey: Uint8Array.of(
        ...[0, 0, 0, 11, ...new TextEncoder().encode("ssh-ed25519"), 0, 0, 0, 32],
        ...Array.from({ length: 32 }, (_, i) => i),
      ),
    });
    expect(sshKey).toBe("key");
  });

  test("ホスト鍵は、.pub のファイルの 1 行をコメントと改行ごと貼ってもよい", () => {
    const pasted = read({ box: { ...BOX, hostKey: `${BOX.hostKey} root@box\n` } });
    expect(pasted).toEqual(read({ box: BOX }));
  });

  test.each([
    ["MACHINES がない", undefined, "MACHINES"],
    ["MACHINES が JSON の文字列", JSON.stringify({ box: BOX }), "MACHINES"],
    ["マシンがない", {}, "MACHINES"],
    ["名前が数字だけ", { "1": BOX }, "MACHINES"],
    ["名前に / がある", { "a/b": BOX }, "MACHINES"],
    ["マシンがオブジェクトでない", { box: "box.example.com:22" }, "MACHINES.box"],
    ["address にポートがない", { box: { ...BOX, address: "box.example.com" } }, "MACHINES.box.address"],
    ["address のポートが範囲の外", { box: { ...BOX, address: "box.example.com:65536" } }, "MACHINES.box.address"],
    ["address が URL", { box: { ...BOX, address: "ssh://box.example.com:22" } }, "MACHINES.box.address"],
    ["user が空", { box: { ...BOX, user: "" } }, "MACHINES.box.user"],
    ["hostKey がない", { box: { ...BOX, hostKey: undefined } }, "MACHINES.box.hostKey"],
    ["hostKey が空", { box: { ...BOX, hostKey: "" } }, "MACHINES.box.hostKey"],
    ["hostKey に種類がない", { box: { ...BOX, hostKey: ED25519 } }, "MACHINES.box.hostKey"],
    ["hostKey が指紋", { box: { ...BOX, hostKey: "SHA256:abc" } }, "MACHINES.box.hostKey"],
    ["hostKey が base64 でない", { box: { ...BOX, hostKey: "ssh-ed25519 AAAA..." } }, "MACHINES.box.hostKey"],
    ["hostKey が途中で切れている", { box: { ...BOX, hostKey: BOX.hostKey.slice(0, -4) } }, "MACHINES.box.hostKey"],
    ["hostKey の種類と中身が違う", { box: { ...BOX, hostKey: `ssh-ed25519 ${RSA}` } }, "MACHINES.box.hostKey"],
    ["hostKey が ed25519 でない", { box: { ...BOX, hostKey: `ssh-rsa ${RSA}` } }, "MACHINES.box.hostKey"],
    ["hostKey に 2 行ある", { box: { ...BOX, hostKey: `${BOX.hostKey} root@box\n${BOX.hostKey}` } }, "MACHINES.box.hostKey"],
    ["hostKey が種類のあとで改行している", { box: { ...BOX, hostKey: `ssh-ed25519\r\n${ED25519}` } }, "MACHINES.box.hostKey"],
    ["2 台目だけが間違っている", { box: BOX, bad: { ...BOX, user: 1 } }, "MACHINES.bad.user"],
    ["address が wrangler.example.jsonc の例のまま", { box: EXAMPLE.MACHINES.box }, "MACHINES.box.address"],
    ["address が RFC 5737 のほかの例", { box: { ...BOX, address: "198.51.100.7:22" } }, "MACHINES.box.address"],
    ["address が RFC 5737 のもう 1 つの例", { box: { ...BOX, address: "203.0.113.9:2222" } }, "MACHINES.box.address"],
    ["hostKey が wrangler.example.jsonc の例のまま", { box: { ...BOX, hostKey: EXAMPLE.MACHINES.box.hostKey } }, "MACHINES.box.hostKey"],
  ])("%s なら、その場所を書いた ConfigError になる", (_, machines, path) => {
    expect(() => read(machines)).toThrow(ConfigError);
    expect(() => read(machines)).toThrow(path);
  });

  test.each([undefined, "", 1])("SSH_KEY が %j なら ConfigError になる", (sshKey) => {
    expect(() => readConfig({ MACHINES: { box: BOX }, SSH_KEY: sshKey })).toThrow(ConfigError);
  });

  test("ConfigError の文に、アドレス・ユーザー名・鍵を入れない", () => {
    const secret = { address: "secret-host.example.com:22", user: "secret-user", hostKey: "ssh-ed25519 c2VjcmV0" };
    const broken = [{ box: secret }, { box: { ...secret, address: "secret-host.example.com" } }, { "1secret-name": secret }];
    for (const machines of broken) {
      expect(() => readConfig({ MACHINES: machines, SSH_KEY: "secret-key" })).toThrow(/^(?!.*(secret-|c2VjcmV0))/s);
    }
  });
});

describe("readGateConfig", () => {
  /** 20 バイトの "12345678901234567890"。RFC 6238 の例の種。 */
  const SEED = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
  const GATE = { ACCESS_TEAM_DOMAIN: "my-team.cloudflareaccess.com", ACCESS_AUD: "0a".repeat(32), TOTP_SECRET: SEED };

  test("team のドメインを JWT の発行元に、種をバイト列に直す", () => {
    expect(readGateConfig(GATE)).toEqual({
      issuer: "https://my-team.cloudflareaccess.com",
      audience: "0a".repeat(32),
      totpSeed: new TextEncoder().encode("12345678901234567890"),
    });
  });

  test("種は、20 バイトより長くても、末尾に = や改行が付いていてもよい", () => {
    const { totpSeed } = readGateConfig({ ...GATE, TOTP_SECRET: `${SEED}GE======\n` });
    expect(new TextDecoder().decode(totpSeed)).toBe("123456789012345678901");
  });

  test.each([
    ["ACCESS_TEAM_DOMAIN", undefined],
    ["ACCESS_TEAM_DOMAIN", ""],
    ["ACCESS_TEAM_DOMAIN", "https://my-team.cloudflareaccess.com"],
    ["ACCESS_TEAM_DOMAIN", "my-team.cloudflareaccess.com/"],
    ["ACCESS_TEAM_DOMAIN", "evil.example.com"],
    ["ACCESS_TEAM_DOMAIN", "evil.example.com/.cloudflareaccess.com"],
    ["ACCESS_TEAM_DOMAIN", "evil.example.com#.cloudflareaccess.com"],
    ["ACCESS_TEAM_DOMAIN", "me@my-team.cloudflareaccess.com"],
    ["ACCESS_TEAM_DOMAIN", "my-team.cloudflareaccess.com.example.com"],
    ["ACCESS_TEAM_DOMAIN", ".cloudflareaccess.com"],
    ["ACCESS_AUD", undefined],
    ["ACCESS_AUD", ""],
    ["ACCESS_AUD", "0a"],
    ["ACCESS_AUD", ["0a".repeat(32)]],
    ["TOTP_SECRET", undefined],
    ["TOTP_SECRET", ""],
    ["TOTP_SECRET", SEED.slice(0, 31)],
    ["TOTP_SECRET", SEED.toLowerCase()],
    ["TOTP_SECRET", `${SEED}1`],
    ["TOTP_SECRET", `${SEED}G`],
    ["TOTP_SECRET", `otpauth://totp/x?secret=${SEED}`],
    ["TOTP_SECRET", "31323334353637383930313233343536373839"],
    ["ACCESS_TEAM_DOMAIN", EXAMPLE.ACCESS_TEAM_DOMAIN],
    ["ACCESS_AUD", EXAMPLE.ACCESS_AUD],
  ])("%s が %j なら、その名前だけを書いた ConfigError になる", (name, value) => {
    const read = () => readGateConfig({ ...GATE, [name]: value });
    expect(read).toThrow(ConfigError);
    expect(read).toThrow(name);
    expect(read).toThrow(/^(?!.*(evil|my-team|GEZDGNBV|gezdgnbv))/s);
  });
});
