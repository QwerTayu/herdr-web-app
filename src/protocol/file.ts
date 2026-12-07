import { decodeBase64 } from "./base64.ts";
import { HcError } from "./errors.ts";
import { orNull, readInteger, readRecord, readString } from "./json.ts";
import { PieceSize } from "./pieces.ts";

// マシンのファイルを、見るためだけに読む。core の `machine.exec` で、決まった形のコマンドだけを動かす。
// パスは、いつもシェルの文の外の引数として渡す。書き換えるメソッドは使わない。
// 答えは 1 つのフレームで届き、その間は端末の文字も届かない。ファイルを送るときと同じに、小さく分けて読む。

/** 一度に読めるファイルの大きさ。 */
export const MAX_READ_BYTES = 64 * 1024 * 1024;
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
  /** 読んでいる間に、大きさが変わったか、消えた。 */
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

type Call = (method: string, params: object) => Promise<unknown>;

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
  const total = await sizeOf(call, file);
  if (total > MAX_READ_BYTES) throw new FileError("tooBig", `${total} バイト`);
  if (signal.aborted) return null;
  onProgress(0, total);
  const bytes = new Uint8Array(total);
  const size = new PieceSize(BLOCK);
  for (let offset = 0; offset < total; ) {
    // 進み具合を見て、やめることがある。
    if (signal.aborted) return null;
    const wanted = Math.min(size.bytes, total - offset);
    const startedAt = Date.now();
    const argv = ["dd", `if=${file.path}`, `bs=${BLOCK}`, `skip=${offset / BLOCK}`, `count=${size.bytes / BLOCK}`];
    const { code, stdout } = await run(call, file.on, argv);
    if (signal.aborted) return null;
    if (code !== 0 || stdout.length !== wanted) throw new FileError("changed");
    size.took(Date.now() - startedAt);
    bytes.set(stdout, offset);
    offset += wanted;
    onProgress(offset, total);
  }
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

/** フォルダの中の、ふつうのファイルの名前。`.` で始まるものは入らない。並びは決まっていない。 */
export async function listFolder(call: Call, folder: FilePlace): Promise<string[]> {
  const { code, stdout } = await run(call, folder.on, ["sh", "-c", LIST, "sh", folder.path]);
  if (code !== 0) throw new FileError(code === GONE ? "missing" : "failed");
  // 最後の名前は、NUL のあとの空か、出力が多すぎて途中で切れたもの。
  return new TextDecoder().decode(stdout).split("\0").slice(0, -1);
}

// 終了コードで、読めないわけを返す。シェルやコマンドが自分で使う番号と重ならないようにする。
const GONE = 10;
const FOLDER = 11;
const NOT_FILE = 12;
const DENIED = 13;
const SIZE = `[ -d "$1" ] && exit ${FOLDER}; [ -e "$1" ] || exit ${GONE}; [ -f "$1" ] || exit ${NOT_FILE}; [ -r "$1" ] || exit ${DENIED}; exec wc -c < "$1"`;
const LIST = `cd "$1" || exit ${GONE}; for name in *; do [ -f "$name" ] && printf '%s\\0' "$name"; done; exit 0`;
const SIZE_PROBLEMS: ReadonlyMap<number | null, FileProblem> = new Map([
  [GONE, "missing"],
  [FOLDER, "folder"],
  [NOT_FILE, "notFile"],
  [DENIED, "denied"],
]);

async function sizeOf(call: Call, { path, on }: FilePlace): Promise<number> {
  const { code, stdout, stderr } = await run(call, on, ["sh", "-c", SIZE, "sh", path]);
  const total = Number(new TextDecoder().decode(stdout).trim());
  if (code === 0 && Number.isSafeInteger(total) && total >= 0) return total;
  throw new FileError(SIZE_PROBLEMS.get(code) ?? "failed", stderr);
}

type Ran = { readonly code: number | null; readonly stdout: Uint8Array; readonly stderr: string };

/** 動かした結果。終わらなかったときと、core に断られたときは FileError。 */
async function run(call: Call, on: string | null, argv: readonly string[]): Promise<Ran> {
  const params = on === null ? { argv } : { argv, on };
  const result = await call("machine.exec", params).catch((error: unknown) => {
    throw error instanceof HcError ? refusal(error) : error;
  });
  const ran = readRecord(result, "machine.exec");
  if (ran.timed_out === true) throw new FileError("failed", "時間内に終わらなかった");
  return {
    code: orNull(readInteger)(ran.code, "machine.exec.code"),
    stdout: decodeBase64(readString(ran.stdout, "machine.exec.stdout")),
    stderr: new TextDecoder().decode(decodeBase64(readString(ran.stderr, "machine.exec.stderr"))),
  };
}

function refusal({ kind, message }: HcError): FileError {
  const isAway = kind === "machine_unknown" || kind === "unavailable";
  return new FileError(isAway ? "unreachable" : "failed", `${kind}: ${message}`);
}
