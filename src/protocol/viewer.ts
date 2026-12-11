import { type AbsolutePath, readAbsolutePath } from "./file.ts";
import { isRecord } from "./json.ts";

// Herdr アプリの mod のうち、ブラウザでも見せるもの。並びの文書の block は `{ "mod": 名前, "props": {...} }` で、
// props はアプリが mod に渡したまま入る。md-preview・image-view・pdf-view は `props.file` に絶対パスを持つ。

/** `html` はアプリに mod がなく、並びの文書には出ない。ブラウザだけの窓（files の木と「View here」）で開く。 */
export type FileViewerKind = "markdown" | "image" | "pdf" | "html";

export type Viewer =
  /** 開くファイル。コマンドパレットで開いたタブのように、並びに残っていなければ null。 */
  | { readonly kind: FileViewerKind; readonly file: AbsolutePath | null }
  | { readonly kind: "git-graph" }
  | { readonly kind: "changes" }
  | { readonly kind: "files" }
  /** ブラウザでは見せない mod。 */
  | { readonly kind: "other"; readonly name: string };

const FILE_VIEWERS: ReadonlyMap<string, FileViewerKind> = new Map([
  ["md-preview", "markdown"],
  ["image-view", "image"],
  ["pdf-view", "pdf"],
]);

/** props が壊れていても、どの mod かはわかる。ファイルが読めなければ `file` を null にする。 */
export function readViewer(name: string, props: unknown): Viewer {
  const kind = FILE_VIEWERS.get(name);
  if (kind) return { kind, file: readAbsolutePath(isRecord(props) ? props.file : null) };
  if (name === "git-graph") return { kind: "git-graph" };
  if (name === "changes") return { kind: "changes" };
  if (name === "files") return { kind: "files" };
  return { kind: "other", name };
}
