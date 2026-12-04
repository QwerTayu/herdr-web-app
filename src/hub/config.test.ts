import { describe, expect, test } from "vitest";
import { ConfigError, readConfig } from "./config.ts";

/** 鍵の中身は 0 から 31 までの並び。 */
const ED25519 = "AAAAC3NzaC1lZDI1NTE5AAAAIAABAgMEBQYHCAkKCwwNDg8QERITFBUWFxgZGhscHR4f";
const RSA = "AAAAB3NzaC1yc2EAAAADAQABAAAAAwECAw==";
const BOX = { address: "192.0.2.1:22", user: "me", hostKey: `ssh-ed25519 ${ED25519}` };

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
    ["マシンがオブジェクトでない", { box: "192.0.2.1:22" }, "MACHINES.box"],
    ["address にポートがない", { box: { ...BOX, address: "192.0.2.1" } }, "MACHINES.box.address"],
    ["address のポートが範囲の外", { box: { ...BOX, address: "192.0.2.1:65536" } }, "MACHINES.box.address"],
    ["address が URL", { box: { ...BOX, address: "ssh://192.0.2.1:22" } }, "MACHINES.box.address"],
    ["user が空", { box: { ...BOX, user: "" } }, "MACHINES.box.user"],
    ["hostKey がない", { box: { ...BOX, hostKey: undefined } }, "MACHINES.box.hostKey"],
    ["hostKey が空", { box: { ...BOX, hostKey: "" } }, "MACHINES.box.hostKey"],
    ["hostKey に種類がない", { box: { ...BOX, hostKey: ED25519 } }, "MACHINES.box.hostKey"],
    ["hostKey が指紋", { box: { ...BOX, hostKey: "SHA256:abc" } }, "MACHINES.box.hostKey"],
    ["hostKey が base64 でない", { box: { ...BOX, hostKey: "ssh-ed25519 AAAA..." } }, "MACHINES.box.hostKey"],
    ["hostKey が途中で切れている", { box: { ...BOX, hostKey: BOX.hostKey.slice(0, -4) } }, "MACHINES.box.hostKey"],
    ["hostKey の種類と中身が違う", { box: { ...BOX, hostKey: `ssh-ed25519 ${RSA}` } }, "MACHINES.box.hostKey"],
    ["hostKey が ed25519 でない", { box: { ...BOX, hostKey: `ssh-rsa ${RSA}` } }, "MACHINES.box.hostKey"],
    ["2 台目だけが間違っている", { box: BOX, bad: { ...BOX, user: 1 } }, "MACHINES.bad.user"],
  ])("%s なら、その場所を書いた ConfigError になる", (_, machines, path) => {
    expect(() => read(machines)).toThrow(ConfigError);
    expect(() => read(machines)).toThrow(path);
  });

  test.each([undefined, "", 1])("SSH_KEY が %j なら ConfigError になる", (sshKey) => {
    expect(() => readConfig({ MACHINES: { box: BOX }, SSH_KEY: sshKey })).toThrow(ConfigError);
  });

  test("ConfigError の文に、アドレス・ユーザー名・鍵を入れない", () => {
    const secret = { address: "192.0.2.77:22", user: "secret-user", hostKey: "ssh-ed25519 c2VjcmV0" };
    const broken = [{ box: secret }, { box: { ...secret, address: "192.0.2.77" } }, { "192.0.2.77": secret }];
    for (const machines of broken) {
      expect(() => readConfig({ MACHINES: machines, SSH_KEY: "secret-key" })).toThrow(/^(?!.*(192|secret-|c2VjcmV0))/s);
    }
  });
});
