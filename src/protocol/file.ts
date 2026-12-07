import { decodeBase64 } from "./base64.ts";
import { HcError } from "./errors.ts";
import { orNull, readBoolean, readInteger, readRecord, readString } from "./json.ts";
import { PieceSize } from "./pieces.ts";

// マシンのファイルを、見るためだけに読む。core の `machine.exec` で、決まった形のコマンドだけを動かす。
// パスは、いつもシェルの文の外の引数として渡す。書き換えるメソッドは使わない。
// 答えは 1 つのフレームで届き、その間は端末の文字も届かない。ファイルを送るときと同じに、小さく分けて読む。

/** 一度に読めるファイルの大きさ。 */
export const MAX_READ_BYTES = 64 * 1024 * 1024;
/** `machine.exec` の標準出力で一度に受け取れる大きさ。 */
export const MAX_REMOTE_BYTES = 8 * 1024 * 1024;
const MAX_PATH_LENGTH = 4096;
/** dd が 1 度に読む大きさ。かたまりは、この倍数にする。 */
const BLOCK = 4096;

declare const absolute: unique symbol;

/** `/` で始まり、NUL を含まない、4096 文字までのパス。`readAbsolutePath` でだけ作る。 */
export type AbsolutePath = string & { readonly [absolute]: true };

/** 外から来た値を、パスとして確かめる。合わなければ null。 */
export function readAbsolutePath(value: unknown): AbsolutePath | null {
  const isPath = typeof value === "string" && value.startsWith("/") && value.length <= MAX_PATH_LENGTH && !value.includes("\0");
  return isPath ? (value as AbsolutePath) : null;
}

/** パスのあるフォルダ。`/a` なら `/`。 */
export function parentFolder(path: AbsolutePath): AbsolutePath {
  return (path.slice(0, path.lastIndexOf("/")) || "/") as AbsolutePath;
}

/** パスの最後の名前。 */
export function fileName(path: AbsolutePath): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** フォルダの中の `name`。`name` が 1 つの名前でなければ null。 */
export function inFolder(folder: AbsolutePath, name: string): AbsolutePath | null {
  if (name === "" || name === "." || name === ".." || name.includes("/")) return null;
  return readAbsolutePath(folder.endsWith("/") ? `${folder}${name}` : `${folder}/${name}`);
}

/** `baseFile` のあるフォルダからの相対パスを、絶対パスに直す。外のスキーマや `/` で始まるものは null。 */
export function resolveRelativePath(baseFile: AbsolutePath, relative: string): AbsolutePath | null {
  if (relative === "" || relative.startsWith("/") || relative.startsWith("#") || relative.includes("\0") || relative.includes("\\")) {
    return null;
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(relative)) return null;
  const rawPath = relative.split(/[?#]/, 1)[0] ?? "";
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  if (decoded === "" || decoded.startsWith("/") || decoded.includes("\0") || decoded.includes("\\")) return null;
  const pieces = decoded.split("/");
  const last = pieces.at(-1);
  if (!last || last === "." || last === "..") return null;
  const parts = parentFolder(baseFile).split("/").filter(Boolean);
  for (const piece of pieces) {
    if (piece === "" || piece === ".") continue;
    if (piece === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else {
      parts.push(piece);
    }
  }
  return parts.length === 0 ? null : readAbsolutePath(`/${parts.join("/")}`);
}

declare const httpUrl: unique symbol;

/** `http://` か `https://` で始まり、空白と制御文字を含まない URL。`readHttpUrl` でだけ作る。 */
export type HttpUrl = string & { readonly [httpUrl]: true };

/** 外から来た値を、http か https の URL として確かめる。合わなければ null。 */
export function readHttpUrl(value: unknown): HttpUrl | null {
  const isUrl =
    typeof value === "string" &&
    value.length <= MAX_PATH_LENGTH &&
    /^https?:\/\/[^/?#\s\u0000-\u001f\u007f]+[^\s\u0000-\u001f\u007f]*$/i.test(value);
  return isUrl ? (value as HttpUrl) : null;
}

/** 読むファイル。`on` は、つないだ core が足した別のマシンの名前。つないだマシンのファイルなら null。 */
export type FilePlace = { readonly path: AbsolutePath; readonly on: string | null };

export type FileProblem =
  | "missing"
  | "folder"
  /** 装置や名前付きパイプなど、ふつうのファイルではない。 */
  | "notFile"
  | "denied"
  | "tooBig"
  | "notText"
  /** 読んでいる間に、大きさか中身が変わったか、消えた。 */
  | "changed"
  /** core の先のマシンに届かない。 */
  | "unreachable"
  | "failed";

/** ファイルを読めなかったわけ。接続が切れたときは、DisconnectedError のまま伝える。 */
export class FileError extends Error {
  override readonly name = "FileError";
  readonly problem: FileProblem;

  constructor(problem: FileProblem, message: string = problem) {
    super(message);
    this.problem = problem;
  }
}

export type Call = (method: string, params: object) => Promise<unknown>;

export type ReadOptions = {
  readonly file: FilePlace;
  /** `aborted` になったら、続きを読まない。 */
  readonly signal: { readonly aborted: boolean };
  /** 読み終えたバイト数と、ファイルの大きさ。大きさがわかったときと、かたまりが届くたびに呼ぶ。 */
  readonly onProgress: (received: number, total: number) => void;
};

/** やめたら null。読めなければ FileError。 */
export async function readFile(call: Call, { file, signal, onProgress }: ReadOptions): Promise<Uint8Array<ArrayBuffer> | null> {
  if (signal.aborted) return null;
  const before = await statOf(call, file);
  const total = before.bytes;
  if (total > MAX_READ_BYTES) throw new FileError("tooBig", `${total} バイト`);
  if (signal.aborted) return null;
  onProgress(0, total);
  const bytes = new Uint8Array(total);
  const size = new PieceSize(BLOCK);
  let offset = 0;
  do {
    // 進み具合を見て、やめることがある。
    if (signal.aborted) return null;
    const rest = total - offset;
    // 最後のかたまりは、ファイルの終わりより先まで頼む。伸びていたら、頼んだより多く届く。
    const isLast = rest <= size.bytes;
    const wanted = isLast ? rest : size.bytes;
    const blocks = isLast ? Math.floor(rest / BLOCK) + 1 : size.bytes / BLOCK;
    const startedAt = Date.now();
    const argv = ["sh", "-c", PIECE, "sh", file.path, String(offset / BLOCK), String(blocks)];
    const { code, stdout } = await run(call, file.on, argv);
    if (signal.aborted) return null;
    if (code !== 0 || stdout.length !== wanted) throw new FileError("changed");
    size.took(Date.now() - startedAt);
    bytes.set(stdout, offset);
    offset += wanted;
    onProgress(offset, total);
  } while (offset < total);
  // 同じ大きさの別のファイルに置き換わったか、書き換えられたかは、読む前と比べてわかる。
  const after = await statOf(call, file).catch((error: unknown) => {
    throw error instanceof FileError ? new FileError("changed") : error;
  });
  if (signal.aborted) return null;
  if (after.identity !== before.identity) throw new FileError("changed");
  return bytes;
}

/** UTF-8 のテキストとして読む。やめたら null。 */
export async function readText(call: Call, options: ReadOptions): Promise<string | null> {
  const bytes = await readFile(call, options);
  try {
    return bytes && new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    throw new FileError("notText");
  }
}

/**
 * ファイルの大きさと、書き換えた時刻（秒）をつないだもの。書き換わったかを比べるためだけに使う。
 * リンクは、その先のファイルを見る。読めなければ FileError。
 */
export async function stampOf(call: Call, file: FilePlace): Promise<string> {
  const { code, stdout, stderr } = await run(call, file.on, ["sh", "-c", STAMP, "sh", file.path]);
  const stamp = new TextDecoder().decode(stdout).trim();
  if (code === 0 && /^\d+ \d+$/.test(stamp)) return stamp;
  throw new FileError(SIZE_PROBLEMS.get(code) ?? "failed", stderr);
}

/** フォルダの中の、ふつうのファイルの名前。`.` で始まるものは入らない。並びは決まっていない。 */
export async function listFolder(call: Call, folder: FilePlace): Promise<string[]> {
  const { code, stdout } = await run(call, folder.on, ["sh", "-c", LIST, "sh", folder.path]);
  if (code !== 0) throw new FileError(code === GONE ? "missing" : "failed");
  // どの名前も NUL で終わるので、最後は空。出力が多すぎて切れたものは、run が断る。
  return new TextDecoder().decode(stdout).split("\0").slice(0, -1);
}

// 終了コードで、読めないわけを返す。シェルやコマンドが自分で使う番号と重ならないようにする。
const GONE = 10;
const FOLDER = 11;
const NOT_FILE = 12;
const DENIED = 13;
/**
 * 大きさ・inode・更新時刻を、空白で区切って出す。stat の書き方は、GNU と BusyBox が `-c`、macOS（BSD）が `-f`。
 * どちらの書き方かは `/` で試して決める（GNU の `-f` は、別の意味で、ほかのことを出すため）。
 * どちらも使えないマシンでは、wc で大きさだけを出す。そのときは、同じ大きさの置き換えに気づけない。
 */
const STAT = [
  `[ -d "$1" ] && exit ${FOLDER}; [ -e "$1" ] || exit ${GONE}; [ -f "$1" ] || exit ${NOT_FILE}; [ -r "$1" ] || exit ${DENIED}`,
  `if stat -c %s / >/dev/null 2>&1; then exec stat -L -c '%s %i %Y' "$1"; fi`,
  `if stat -f %z / >/dev/null 2>&1; then exec stat -L -f '%z %i %m' "$1"; fi`,
  `exec wc -c < "$1"`,
].join("\n");
/** かたまり 1 つ。読む間に名前付きパイプなどに替わっていたら、dd に開かせない（開くと、書く側が来るまで止まる）。 */
const PIECE = `[ -f "$1" ] || exit ${NOT_FILE}; exec dd if="$1" bs=${BLOCK} skip="$2" count="$3"`;
/** リンクと `..` は、dd がファイルを開くときと同じに、リンクの先でたどる（`-P`）。 */
const LIST = `cd -P -- "$1" || exit ${GONE}; for name in *; do [ -f "$name" ] && printf '%s\\0' "$name"; done; exit 0`;
// stat の書き方は、Linux（GNU）と macOS（BSD）で違う。GNU の形を先に試す。BSD の stat は -c を知らずに失敗する。
const STAMP = `[ -f "$1" ] || exit ${GONE}; stat -L -c '%s %Y' "$1" 2>/dev/null || exec stat -L -f '%z %m' "$1"`;
const CURL_TOO_BIG = 63;
/** 大きさと書き換えた時刻の指紋。`statFile` が使う。 */
const FINGERPRINT = `[ -d "$1" ] && exit ${FOLDER}; [ -e "$1" ] || exit ${GONE}; [ -f "$1" ] || exit ${NOT_FILE}; [ -r "$1" ] || exit ${DENIED}; stat -L -c '%s:%y' "$1" 2>/dev/null || stat -L -f '%z:%Fm' "$1" 2>/dev/null || stat -L -f '%z:%m' "$1"`;
const SIZE_PROBLEMS: ReadonlyMap<number | null, FileProblem> = new Map([
  [GONE, "missing"],
  [FOLDER, "folder"],
  [NOT_FILE, "notFile"],
  [DENIED, "denied"],
]);

/** ファイルの大きさと書き換えた時刻の指紋。macOS と Linux の両方で動く。 */
export async function statFile(call: Call, { path, on }: FilePlace): Promise<string> {
  const { code, stdout, stderr } = await run(call, on, ["sh", "-c", FINGERPRINT, "sh", path]);
  const stamp = new TextDecoder().decode(stdout).trim();
  if (code === 0 && /^\d+:.+$/.test(stamp)) return stamp;
  throw new FileError(SIZE_PROBLEMS.get(code) ?? "failed", stderr);
}

/** ネットの画像をマシンが `curl` で取って返す。http と https のほかは取らない。 */
export async function fetchRemoteFile(call: Call, url: HttpUrl, on: string | null = null): Promise<Uint8Array<ArrayBuffer>> {
  const argv = [
    "curl",
    "-fsSL",
    "--proto",
    "=http,https",
    "--proto-redir",
    "=http,https",
    // core が TIMEOUT_SECONDS で止めるより先に、curl 自身がやめて、わけを stderr に書く。
    "--max-time",
    "8",
    "--max-filesize",
    String(MAX_REMOTE_BYTES),
    "--",
    url,
  ];
  const { code, stdout, stderr, truncated } = await run(call, on, argv, true);
  if (truncated || code === CURL_TOO_BIG || stdout.length > MAX_REMOTE_BYTES) throw new FileError("tooBig");
  if (code !== 0) throw new FileError("failed", stderr);
  const bytes = new Uint8Array(stdout.length);
  bytes.set(stdout);
  return bytes;
}

/** ファイルの大きさと、置き換えや書き換えで変わる見分け。 */
type Stat = { readonly bytes: number; readonly identity: string };
/** STAT が出すもの。stat なら大きさ・inode・更新時刻、wc なら大きさだけ。 */
const STAT_OUTPUT = /^\s*(\d+)(?: \d+ -?\d+)?\s*$/;

async function statOf(call: Call, { path, on }: FilePlace): Promise<Stat> {
  const { code, stdout, stderr } = await run(call, on, ["sh", "-c", STAT, "sh", path]);
  const text = new TextDecoder().decode(stdout);
  const match = code === 0 ? STAT_OUTPUT.exec(text) : null;
  const bytes = Number(match?.[1]);
  if (Number.isSafeInteger(bytes)) return { bytes, identity: text.trim() };
  throw new FileError(SIZE_PROBLEMS.get(code) ?? "failed", stderr);
}

/** `truncated` は、出力が多すぎて、初めの 8 MB だけを受け取った。 */
export type Ran = { readonly code: number | null; readonly stdout: Uint8Array; readonly stderr: string; readonly truncated: boolean };

/**
 * core が、動かしたものを止めるまでの秒数（既定は 60 秒）。どのコマンドも、ふつうは 1 秒もかからない。
 * 止まったものが、やめたあとも長く残ったり、積み上がったりしないようにする。
 */
const TIMEOUT_SECONDS = 10;

/**
 * 動かした結果。終わらなかったときと、core に断られたときは FileError。
 * 出力が途中で切れたものも断る。切れた分だけでも読める読み手（git の差分、ネットの画像）が、`allowTruncated` で受け取る。
 */
export async function run(call: Call, on: string | null, argv: readonly string[], allowTruncated = false): Promise<Ran> {
  const params = on === null ? { argv, timeout: TIMEOUT_SECONDS } : { argv, timeout: TIMEOUT_SECONDS, on };
  const result = await call("machine.exec", params).catch((error: unknown) => {
    throw error instanceof HcError ? refusal(error) : error;
  });
  const ran = readRecord(result, "machine.exec");
  const timedOut = readBoolean(ran.timed_out, "machine.exec.timed_out");
  const truncated = readBoolean(ran.truncated, "machine.exec.truncated");
  const done = {
    code: orNull(readInteger)(ran.code, "machine.exec.code"),
    stdout: decodeBase64(readString(ran.stdout, "machine.exec.stdout")),
    stderr: new TextDecoder().decode(decodeBase64(readString(ran.stderr, "machine.exec.stderr"))),
    truncated,
  };
  if (timedOut) throw new FileError("failed", "時間内に終わらなかった");
  // 大きさも、かたまりも、フォルダの一覧も、途中で切れたものは使えない。
  if (truncated && !allowTruncated) throw new FileError("failed", "出力が多すぎて、途中で切れた");
  return done;
}

function refusal({ kind, message }: HcError): FileError {
  const isAway = kind === "machine_unknown" || kind === "unavailable";
  return new FileError(isAway ? "unreachable" : "failed", `${kind}: ${message}`);
}
