import {
  type AbsolutePath,
  type Call,
  FileError,
  type FilePlace,
  type FileViewerKind,
  readAbsolutePath,
  run,
  stampOf,
} from "../protocol/index.ts";
import { callOn } from "./file-load.ts";
import type { Machine } from "./machine.ts";
import { resolveTerminalPath } from "./terminal-links.ts";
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

/** マシン上で確認できたパスの種類。 */
export type PathKind = "file" | "folder";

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
 * - 画像・PDF・Markdown のファイルは先頭に「View here」（フォルダには付けない）。
 * - macOS のマシンでは「Open with the default app」「Reveal in Finder」を続ける。
 */
export function choicesFor(path: AbsolutePath, isMac: boolean, kind: PathKind = "file"): readonly OpenOption[] {
  const options: OpenOption[] = [];
  const viewer = kind === "file" ? viewerKindForPath(path) : null;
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

/**
 * マシンにそのパスがあるかを `stampOf`（1 回の `machine.exec`）で確かめる。
 * ふつうのファイル（読み取り権限がないものを含む）なら `"file"`、フォルダなら `"folder"`、
 * ないパスや通信できないときは `null` を返す。
 */
export async function checkPathKind(call: Call, file: FilePlace): Promise<PathKind | null> {
  try {
    await stampOf(call, file);
    return "file";
  } catch (error) {
    if (error instanceof FileError) {
      if (error.problem === "folder") return "folder";
      if (error.problem === "denied") return "file";
    }
    return null;
  }
}

export type ResolvedTarget = {
  readonly path: AbsolutePath;
  readonly kind: PathKind;
};

/**
 * 端末のパスを押したときに、ホーム解決・絶対パス化・存在確認を行う。
 * 確かめている間に二重に押されても、`machine.exec` を重ねて呼ばず無視する。
 */
export class PathProbe {
  #activeId: number | null = null;
  #seq = 0;

  get busy(): boolean {
    return this.#activeId !== null;
  }

  cancel(): void {
    this.#seq++;
  }

  async probe(
    rawPath: string,
    options: {
      readonly cwd: string | null;
      readonly on: string | null;
      readonly call: Call;
      readonly readHome: () => Promise<AbsolutePath | null>;
    },
  ): Promise<ResolvedTarget | null> {
    if (this.#activeId !== null) return null;
    const id = ++this.#seq;
    this.#activeId = id;
    try {
      const home = rawPath.startsWith("~/") ? await options.readHome() : null;
      if (this.#seq !== id) return null;
      const resolved = resolveTerminalPath(rawPath, { cwd: options.cwd, home });
      if (!resolved) return null;
      const kind = await checkPathKind(options.call, { path: resolved, on: options.on });
      if (this.#seq !== id || !kind) return null;
      return { path: resolved, kind };
    } finally {
      if (this.#activeId === id) this.#activeId = null;
    }
  }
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
