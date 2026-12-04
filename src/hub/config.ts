/** つなぎ先のマシン 1 台。 */
export interface Machine {
  readonly name: string;
  /** sshd の `ホスト:ポート`。 */
  readonly address: string;
  readonly user: string;
  /** SSH のやり取りに出てくる形の公開鍵。先頭に鍵の種類を含む。 */
  readonly hostKey: Uint8Array;
}

export interface HubConfig {
  /** 設定に書いた順に並ぶ。 */
  readonly machines: ReadonlyMap<string, Machine>;
  /** ログにも返事にも出さない。 */
  readonly sshKey: string;
}

/** 設定の間違い。文には項目の場所だけを書き、値は入れない。 */
export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

// 数字だけのキーは、書いた順に関係なく先頭に並ぶので、名前の先頭は英字にする。
const NAME = /^[A-Za-z][A-Za-z0-9_-]*$/;
const ADDRESS = /^[A-Za-z0-9.-]+:([0-9]{1,5})$/;

/** 公開鍵の先頭。種類の長さ、種類、鍵の長さが並ぶ。 */
const ED25519_HEADER = Uint8Array.of(0, 0, 0, 11, ...new TextEncoder().encode("ssh-ed25519"), 0, 0, 0, 32);

/** Worker の vars と secret を確かめて型に直す。1 か所でも間違っていれば ConfigError にする。 */
export function readConfig(vars: { readonly MACHINES?: unknown; readonly SSH_KEY?: unknown }): HubConfig {
  if (typeof vars.SSH_KEY !== "string" || vars.SSH_KEY === "") throw new ConfigError("secret の SSH_KEY がない");
  const machines = Object.entries(readRecord(vars.MACHINES, "MACHINES")).map(([name, value]) => readMachine(name, value));
  if (machines.length === 0) throw new ConfigError("MACHINES にマシンがない");
  return { machines: new Map(machines.map((machine) => [machine.name, machine])), sshKey: vars.SSH_KEY };
}

function readMachine(name: string, value: unknown): Machine {
  if (!NAME.test(name)) throw new ConfigError("MACHINES の名前を、英字で始まる英数字と - と _ で書く");
  const path = `MACHINES.${name}`;
  const { address, user, hostKey } = readRecord(value, path);
  if (typeof address !== "string" || !isAddress(address)) {
    throw new ConfigError(`${path}.address を「ホスト:ポート」の形で書く`);
  }
  if (typeof user !== "string" || user === "") throw new ConfigError(`${path}.user に SSH のユーザー名を書く`);
  return { name, address, user, hostKey: readHostKey(hostKey, `${path}.hostKey`) };
}

function isAddress(value: string): boolean {
  const port = Number(ADDRESS.exec(value)?.[1]);
  return port >= 1 && port <= 65535;
}

/** マシンの `ssh_host_ed25519_key.pub` の 1 行を読む。後ろのコメントは捨てる。 */
function readHostKey(value: unknown, path: string): Uint8Array {
  const [type, base64] = typeof value === "string" ? value.trim().split(/\s+/) : [];
  const key = type === "ssh-ed25519" && base64 !== undefined ? decodeBase64(base64) : null;
  if (key?.length !== ED25519_HEADER.length + 32 || ED25519_HEADER.some((byte, i) => key[i] !== byte)) {
    throw new ConfigError(`${path} を「ssh-ed25519 AAAA...」の形で書く`);
  }
  return key;
}

function decodeBase64(value: string): Uint8Array | null {
  try {
    return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

function readRecord(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ConfigError(`${path} をオブジェクトで書く`);
  }
  return Object.fromEntries(Object.entries(value));
}
