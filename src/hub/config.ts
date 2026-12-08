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

/** 門番の設定。 */
export interface GateConfig {
  /** Access の JWT を出す team。`https://<team 名>.cloudflareaccess.com`。 */
  readonly issuer: string;
  /** Access のアプリの AUD。 */
  readonly audience: string;
  /** 登録の番号を作る種。ログにも返事にも出さない。 */
  readonly totpSeed: Uint8Array;
}

/** 設定の間違い。文には項目の場所だけを書き、値は入れない。 */
export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

// 数字だけのキーは、書いた順に関係なく先頭に並ぶので、名前の先頭は英字にする。
const NAME = /^[A-Za-z][A-Za-z0-9_-]*$/;
const ADDRESS = /^[A-Za-z0-9.-]+:([0-9]{1,5})$/;
const TEAM_DOMAIN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?\.cloudflareaccess\.com$/;
const AUDIENCE = /^[0-9a-f]{64}$/;

// wrangler.example.jsonc の例の値。形は正しいので、書き換え忘れると門番が黙って働くように見える。
// 認証の前に ConfigError にして、画面に「The Hub is misconfigured」を出す。
const EXAMPLE_TEAM_DOMAIN = "example.cloudflareaccess.com";
const EXAMPLE_AUDIENCE = /^0{64}$/;
/** RFC 5737 の、文書に書くためだけのアドレス。 */
const EXAMPLE_ADDRESS = /^(192\.0\.2|198\.51\.100|203\.0\.113)\.[0-9]{1,3}:/;
/** wrangler.example.jsonc の hostKey。使い捨てのダミーで、どのマシンのものでもない。 */
const EXAMPLE_HOST_KEY = "AAAAC3NzaC1lZDI1NTE5AAAAICLrD2R+ttmwDKdgVcvRHvaoMVmddFjLzYvOim+BWH6C";

/** RFC 4226 が勧める、種の長さ。 */
const MIN_SEED_BYTES = 20;
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** `.pub` のファイルの 1 行。コメントはあってもなくてもよい。 */
const PUBLIC_KEY_LINE = /^ssh-ed25519[ \t]+(\S+)([ \t].*)?$/;

/** 公開鍵の先頭。種類の長さ、種類、鍵の長さが並ぶ。 */
const ED25519_HEADER = Uint8Array.of(0, 0, 0, 11, ...new TextEncoder().encode("ssh-ed25519"), 0, 0, 0, 32);

/** Worker の vars と secret を確かめて型に直す。1 か所でも間違っていれば ConfigError にする。 */
export function readConfig(vars: { readonly MACHINES?: unknown; readonly SSH_KEY?: unknown }): HubConfig {
  if (typeof vars.SSH_KEY !== "string" || vars.SSH_KEY === "") throw new ConfigError("The SSH_KEY secret is missing");
  const machines = Object.entries(readRecord(vars.MACHINES, "MACHINES")).map(([name, value]) => readMachine(name, value));
  if (machines.length === 0) throw new ConfigError("MACHINES has no machines");
  return { machines: new Map(machines.map((machine) => [machine.name, machine])), sshKey: vars.SSH_KEY };
}

/** 門番の vars と secret を確かめて型に直す。1 か所でも間違っていれば ConfigError にする。 */
export function readGateConfig(vars: {
  readonly ACCESS_TEAM_DOMAIN?: unknown;
  readonly ACCESS_AUD?: unknown;
  readonly TOTP_SECRET?: unknown;
}): GateConfig {
  const { ACCESS_TEAM_DOMAIN: teamDomain, ACCESS_AUD: audience } = vars;
  if (typeof teamDomain !== "string" || !TEAM_DOMAIN.test(teamDomain)) {
    throw new ConfigError("Write ACCESS_TEAM_DOMAIN as <team name>.cloudflareaccess.com");
  }
  if (typeof audience !== "string" || !AUDIENCE.test(audience)) {
    throw new ConfigError("Set ACCESS_AUD to the Access app's AUD (64 hex digits)");
  }
  if (teamDomain === EXAMPLE_TEAM_DOMAIN) {
    throw new ConfigError("ACCESS_TEAM_DOMAIN is still the example value. Set your own Access team domain");
  }
  if (EXAMPLE_AUDIENCE.test(audience)) {
    throw new ConfigError("ACCESS_AUD is still the example value. Set the AUD of your own Access app");
  }
  return { issuer: `https://${teamDomain}`, audience, totpSeed: readSeed(vars.TOTP_SECRET) };
}

function readSeed(value: unknown): Uint8Array {
  const seed = typeof value === "string" ? decodeBase32(value.trim()) : null;
  if (seed === null || seed.length < MIN_SEED_BYTES) {
    throw new ConfigError(`Set the TOTP_SECRET secret to base32 of at least ${MIN_SEED_BYTES} bytes`);
  }
  return seed;
}

function readMachine(name: string, value: unknown): Machine {
  if (!NAME.test(name)) throw new ConfigError("Write MACHINES names with letters, digits, - and _, starting with a letter");
  const path = `MACHINES.${name}`;
  const { address, user, hostKey } = readRecord(value, path);
  if (typeof address !== "string" || !isAddress(address)) {
    throw new ConfigError(`Write ${path}.address as "host:port"`);
  }
  if (EXAMPLE_ADDRESS.test(address)) {
    throw new ConfigError(`${path}.address is still the example value. Set your own machine's host:port`);
  }
  if (typeof user !== "string" || user === "") throw new ConfigError(`Set ${path}.user to the SSH user name`);
  return { name, address, user, hostKey: readHostKey(hostKey, `${path}.hostKey`) };
}

function isAddress(value: string): boolean {
  const port = Number(ADDRESS.exec(value)?.[1]);
  return port >= 1 && port <= 65535;
}

/** マシンの `ssh_host_ed25519_key.pub` の 1 行を読む。後ろのコメントと改行は捨て、2 行以上あれば断る。 */
function readHostKey(value: unknown, path: string): Uint8Array {
  const base64 = typeof value === "string" ? PUBLIC_KEY_LINE.exec(value.trim())?.[1] : undefined;
  const key = base64 === undefined ? null : decodeBase64(base64);
  if (key?.length !== ED25519_HEADER.length + 32 || ED25519_HEADER.some((byte, i) => key[i] !== byte)) {
    throw new ConfigError(`Write ${path} as "ssh-ed25519 AAAA..."`);
  }
  if (base64 === EXAMPLE_HOST_KEY) {
    throw new ConfigError(`${path} is still the example value. Set your own machine's host key`);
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

/** RFC 4648 の base32。途中で切れたものは読まない。 */
function decodeBase32(value: string): Uint8Array | null {
  const bytes: number[] = [];
  let bits = 0;
  let length = 0;
  for (const char of value.replace(/=+$/, "")) {
    const digit = BASE32.indexOf(char);
    if (digit < 0) return null;
    bits = ((bits << 5) | digit) & 0xfff;
    length += 5;
    if (length >= 8) {
      length -= 8;
      bytes.push((bits >> length) & 0xff);
    }
  }
  return length < 5 ? Uint8Array.from(bytes) : null;
}

function readRecord(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ConfigError(`Write ${path} as an object`);
  }
  return Object.fromEntries(Object.entries(value));
}
