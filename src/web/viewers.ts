import type { FilePlace, Viewer } from "../protocol/index.ts";
import { Changes } from "./changes.ts";
import { filesOn } from "./file-load.ts";
import { FileTree } from "./file-tree.ts";
import { GitGraph, gitOn } from "./git-graph.ts";
import { ImageViewer } from "./image-viewer.ts";
import { MarkdownViewer } from "./markdown-viewer.ts";
import type { Machine } from "./machine.ts";
import type { OpenRequest } from "./open-choice.ts";
import { PdfViewer } from "./pdf-viewer.ts";
import { SharedWorkHead } from "./work-status.ts";

// 開いているタブのビューアー。ブラウザで描ける種類だけ、中身を持つ。ほかの種類は、名前だけの場所になる。

/** 種類ごとのビューアー。`kind` で分ける。 */
export type ViewerModel = ImageViewer | PdfViewer | GitGraph | Changes | MarkdownViewer | FileTree;

/** どのマシンの並びにある、どのビューアーか。 */
export type ViewerTarget = { readonly machine: Machine; readonly viewer: Viewer; readonly folder: FilePlace | null };

/** 開いているタブのビューアー。タブから消えたら、読みかけのものも、読んだものも捨てる。 */
export class Viewers {
  readonly #openFile: (request: OpenRequest) => void;
  /** 同じリポジトリの `git status` を、files と changes で分け合う。 */
  readonly #work = new SharedWorkHead();
  #shown: ReadonlyMap<string, ViewerModel> = new Map();

  /** `openFile` は、files の木でファイルを押したときに、開き方の小窓を出す頼み。 */
  constructor(openFile: (request: OpenRequest) => void = () => {}) {
    this.#openFile = openFile;
  }

  /** 見分け（`ViewedViewer.key`）ごとの中身。ブラウザで描けない種類は入らない。 */
  get shown(): ReadonlyMap<string, ViewerModel> {
    return this.#shown;
  }

  show(wanted: ReadonlyMap<string, ViewerTarget>): void {
    const before = this.#shown;
    const shown = new Map<string, ViewerModel>();
    for (const [key, target] of wanted) {
      const model = before.get(key) ?? this.#open(target);
      if (model) shown.set(key, model);
    }
    this.#shown = shown;
    for (const [key, model] of before) if (!shown.has(key)) model.dispose();
  }

  dispose(): void {
    this.show(new Map());
  }

  #open({ machine, viewer, folder }: ViewerTarget): ViewerModel | null {
    if (viewer.kind === "image" && viewer.file) return new ImageViewer(filesOn(machine), viewer.file);
    if (viewer.kind === "pdf" && viewer.file) return new PdfViewer(filesOn(machine), viewer.file);
    if (viewer.kind === "git-graph" && folder) return new GitGraph(gitOn(machine), folder);
    if (viewer.kind === "changes" && folder) return new Changes(gitOn(machine), folder, this.#work);
    if (viewer.kind === "markdown" && viewer.file) return new MarkdownViewer(filesOn(machine), viewer.file);
    if (viewer.kind === "files" && folder) {
      const on = folder.on;
      return new FileTree(filesOn(machine, on), gitOn(machine), this.#work, folder, (path) => this.#openFile({ machine, on, path }));
    }
    return null;
  }
}
