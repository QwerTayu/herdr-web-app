import { type AbsolutePath, type Call, FileError, type FileViewerKind, readAbsolutePath, run } from "../protocol/index.ts";
import { callOn } from "./file-load.ts";
import type { Machine } from "./machine.ts";
import { HOME_ARGV } from "./worktrees.ts";

// 端末に出たパスを押したときに出す選択肢と、選んだあとの実行。
// Herdr アプリの open-choice（mods/open-choice/main.js）と同じ並びにする。

/** ブラウザの重ねた窓で開ける拡張子。画像の拡張子は image-viewer と同じ。 */
const VIEWER_RULES: readonly { readonly ext: RegExp; readonly kind: FileViewerKind; readonly label: string }[] = [
  { ext: /\.(png|jpe?g|gif|webp|svg|bmp|tiff?|heic|heif|avif|ico)$/i, kind: "image", label: "Image View" },
  { ext: /\.pdf$/i, kind: "pdf", label: "PDF View" },
  { ext: /\.(md|markdown|mdown|mkd)$/i, kind: "markdown", label: "Markdown Preview" },
];

export type OpenAction = "open" | "reveal";

export type OpenOption =
  | { readonly kind: "view"; readonly viewerKind: FileViewerKind; readonly label: string; readonly hint: string }
  | { readonly kind: "exec"; readonly action: OpenAction; readonly label: string; readonly hint: string; readonly argv: readonly string[] };

/** パスの拡張子から、ブラウザの重ね窓で開けるビューアーの種類を返す。対応しなければ null。 */
export function viewerKindForPath(path: AbsolutePath): { readonly kind: FileViewerKind; readonly label: string } | null {
  const rule = VIEWER_RULES.find(({ ext }) => ext.test(path));
  return rule ? { kind: rule.kind, label: rule.label } : null;
}

/**
 * macOS の `open` / `open -R` に渡す argv。シェルを通さず、パスは 1 要素で渡す。
 * `-` で始まるパスや、絶対パスとして不正なものは null で断る。
 */
export function openArgv(action: OpenAction, path: string): readonly string[] | null {
  if (path.startsWith("-")) return null;
  const valid = readAbsolutePath(path);
  if (!valid) return null;
  return action === "reveal" ? ["open", "-R", valid] : ["open", valid];
}

/**
 * 小窓に並べる選択肢。
 * - 画像・PDF・Markdown は先頭に「View here」。
 * - macOS のマシンでは「Open with the default app」「Reveal in Finder」を続ける。
 */
export function choicesFor(path: AbsolutePath, isMac: boolean): readonly OpenOption[] {
  const options: OpenOption[] = [];
  const viewer = viewerKindForPath(path);
  if (viewer) {
    options.push({ kind: "view", viewerKind: viewer.kind, label: "View here", hint: viewer.label });
  }
  if (isMac) {
    const open = openArgv("open", path);
    const reveal = openArgv("reveal", path);
    if (open) options.push({ kind: "exec", action: "open", label: "Open with the default app", hint: "open", argv: open });
    if (reveal) options.push({ kind: "exec", action: "reveal", label: "Reveal in Finder", hint: "open -R", argv: reveal });
  }
  return options;
}

/** 端末の住所（`t7` または `server/t7`）から、core の先のマシン名を取り出す。直接の端末なら null。 */
export function remoteOf(address: string): string | null {
  const slash = address.indexOf("/");
  return slash >= 0 ? address.slice(0, slash) : null;
}

/** マシンが macOS かどうかを `uname -s` で確かめる。 */
export async function checkIsMac(call: Call, on: string | null = null): Promise<boolean> {
  const ran = await run(call, on, ["uname", "-s"]);
  if (ran.code !== 0) return false;
  return new TextDecoder().decode(ran.stdout).trim() === "Darwin";
}

/** マシンのホームフォルダを `$HOME` から読む。取れなければ null。 */
export async function readMachineHome(call: Call, on: string | null = null): Promise<AbsolutePath | null> {
  const ran = await run(call, on, HOME_ARGV);
  if (ran.code !== 0) return null;
  return readAbsolutePath(new TextDecoder().decode(ran.stdout).trim());
}

/** macOS のマシンで `open` または `open -R` を動かす。失敗したら人に見せる文を返す。 */
export async function runOpenAction(call: Call, on: string | null, action: OpenAction, path: AbsolutePath): Promise<string | null> {
  const argv = openArgv(action, path);
  if (!argv) return "Invalid file path.";
  try {
    const ran = await run(call, on, argv);
    if (ran.code === 0) return null;
    return ran.stderr.trim() || `Could not open it (exit code ${ran.code ?? "signal"}).`;
  } catch (error) {
    if (error instanceof FileError) return error.message || "Could not open it.";
    return error instanceof Error ? error.message : String(error);
  }
}

/** 開き方の小窓を出してほしいファイル。 */
export type OpenRequest = { readonly machine: Machine; readonly on: string | null; readonly path: AbsolutePath };

/**
 * ビューアー（files の木など）から、このブラウザだけの小窓でファイルを開くよう頼む道。
 * 端末のパスを押したときと同じ小窓に入るので、開き方の並びは 1 か所（`choicesFor`）で決まる。
 */
export class OpenRequests {
  readonly #listeners = new Set<(request: OpenRequest) => void>();

  /** 頼みを受け取る。返した関数で外す。 */
  listen(listener: (request: OpenRequest) => void): () => void {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  ask(request: OpenRequest): void {
    for (const listener of [...this.#listeners]) listener(request);
  }
}

/** マシンごとの `isMac`（`uname -s`）と `home` を 1 度だけ読んで覚える。 */
export class HostInfoCache {
  readonly #isMac = new Map<string, boolean>();
  readonly #isMacPending = new Map<string, Promise<boolean | null>>();
  readonly #home = new Map<string, AbsolutePath>();
  readonly #homePending = new Map<string, Promise<AbsolutePath | null>>();

  #key(machine: Machine, on: string | null): string {
    return `${machine.name}\0${on ?? ""}`;
  }

  peekIsMac(machine: Machine, on: string | null): boolean | null {
    return this.#isMac.get(this.#key(machine, on)) ?? null;
  }

  peekHome(machine: Machine, on: string | null): AbsolutePath | null {
    return this.#home.get(this.#key(machine, on)) ?? null;
  }

  async isMac(machine: Machine, on: string | null): Promise<boolean> {
    const key = this.#key(machine, on);
    const cached = this.#isMac.get(key);
    if (cached !== undefined) return cached;
    let pending = this.#isMacPending.get(key);
    if (!pending) {
      pending = checkIsMac(callOn(machine), on)
        .then((result) => {
          this.#isMac.set(key, result);
          return result;
        })
        .catch(() => null)
        .finally(() => {
          this.#isMacPending.delete(key);
        });
      this.#isMacPending.set(key, pending);
    }
    return (await pending) ?? false;
  }

  async home(machine: Machine, on: string | null): Promise<AbsolutePath | null> {
    const key = this.#key(machine, on);
    const cached = this.#home.get(key);
    if (cached !== undefined) return cached;
    let pending = this.#homePending.get(key);
    if (!pending) {
      pending = readMachineHome(callOn(machine), on)
        .then((result) => {
          if (result) this.#home.set(key, result);
          return result;
        })
        .catch(() => null)
        .finally(() => {
          this.#homePending.delete(key);
        });
      this.#homePending.set(key, pending);
    }
    return pending;
  }
}
