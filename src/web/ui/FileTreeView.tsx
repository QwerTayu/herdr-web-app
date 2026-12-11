import { useEffect, useLayoutEffect, useRef } from "preact/hooks";
import "../file-tree.css";
import type { LoadProblem } from "../file-load.ts";
import { type FileTree, MAX_PREVIEW_BYTES, MAX_PREVIEW_CHARS, MAX_TREE_ROWS, type Previewing, type TreeRow } from "../file-tree.ts";
import type { ViewerModel } from "../viewers.ts";
import { MAX_FOLDER_ENTRIES } from "../../protocol/index.ts";
import type { StyledSpan } from "../markdown-parse.ts";
import { type Readable, useStore } from "../store.ts";
import { homeOf } from "./GitGraphView.tsx";
import { Icon } from "./Icon.tsx";

// Herdr アプリの files と同じに、space のフォルダの木を出す。フォルダを押すと開け閉め、
// ファイルを押すと、このブラウザだけの小窓（open-choice）で開く。見るだけで、何も書き換えない。

/** フォルダを読めなかったわけ。 */
const PROBLEMS: Readonly<Record<LoadProblem, string>> = {
  missing: "The folder doesn't exist.",
  folder: "It isn't a folder.",
  notFile: "It isn't a folder.",
  denied: "No permission to read it.",
  tooBig: "Too much to read.",
  notText: "It isn't a folder.",
  notImage: "It isn't a folder.",
  unsafeSvg: "It isn't a folder.",
  changed: "The folder changed while it was being read.",
  unreachable: "Can't reach the machine behind core.",
  failed: "The machine couldn't read it.",
  offline: "Not connected to the machine. It will reload once connected.",
};

/** 行に出す、短いわけ。 */
const SHORT: Partial<Record<LoadProblem, string>> = {
  missing: "gone",
  denied: "no permission",
  offline: "offline",
  unreachable: "unreachable",
};

/** 何も知らせない `Readable`。files 以外の mod を見ているときも、同じ数の store を見るために使う。 */
const NOTHING: Readable<null> = { get: () => null, subscribe: () => () => {} };

/** files の木が、画像・PDF・Markdown を開いていれば、その中身。ほかは null。 */
export function useOpenedFile(model: ViewerModel | null): Extract<Previewing, { kind: "viewer" }> | null {
  const state = useStore(model?.kind === "files" ? model.state : NOTHING);
  const preview = state && "preview" in state ? state.preview : null;
  return preview?.kind === "viewer" ? preview : null;
}

/** 見出しの左に出す、木に戻る ←。木を見ているときは出さない。 */
export function BackButton({ model }: { readonly model: FileTree }) {
  const { preview } = useStore(model.state);
  if (!preview) return null;
  return (
    <button type="button" class="hb file-back" aria-label="Back to the tree" onClick={() => model.back()}>
      ←
    </button>
  );
}

/** 見出しのないせまい画面で、開いたビューアーの上に出す、木に戻る帯。 */
export function FileBackBar({ model, name }: { readonly model: FileTree; readonly name: string }) {
  return (
    <div class="file-open-bar">
      <button type="button" class="file-back" aria-label="Back to the tree" onClick={() => model.back()}>
        ←
      </button>
      <span class="file-open-name">{name}</span>
    </div>
  );
}

/** 広い画面の見出し。ファイルを見ている間は、木に戻る ← を左に出す（アプリの files と同じ）。 */
export function FileTreeHead({ model }: { readonly model: FileTree }) {
  const { folder, preview } = useStore(model.state);
  return (
    <>
      <span class="name">{preview ? preview.name : "Files"}</span>
      <small>{preview ? preview.path : homeOf(folder.path)}</small>
      <span class="tools">
        <button type="button" class="hb" aria-label="Reload" onClick={() => void model.refresh()}>
          ↻
        </button>
      </span>
    </>
  );
}

/** 指で使う画面の下の帯に、端末のキーの代わりに出す。 */
export function FileTreeKeys({ model }: { readonly model: FileTree }) {
  const { rows, picked, preview } = useStore(model.state);
  // ビューアーで開いたファイルは、そのビューアーの操作を出す（`ViewerKeys` が振り分ける）。
  if (preview?.kind === "viewer") return null;
  if (preview) {
    return (
      <div class="keys viewer-keys file-tree-keys" role="toolbar" aria-label="Viewer controls" onMouseDown={(event) => event.preventDefault()}>
        <div class="grow">
          <button type="button" class="back" onClick={() => model.back()}>
            ← Files
          </button>
          <span class="num">{preview.name}</span>
          <button type="button" class="reload" aria-label="Reload" onClick={() => void model.refresh()}>
            ↻
          </button>
        </div>
      </div>
    );
  }
  const at = picked === null ? -1 : rows.findIndex(({ path }) => path === picked);
  const row = at < 0 ? null : rows[at];
  return (
    <div class="keys viewer-keys file-tree-keys" role="toolbar" aria-label="Viewer controls" onMouseDown={(event) => event.preventDefault()}>
      <div class="grow">
        {rows.length === 0 ? (
          <span class="num">No files</span>
        ) : (
          <>
            <button type="button" aria-label="Previous row" disabled={at === 0} onClick={() => model.step(-1)}>
              ↑
            </button>
            <button type="button" aria-label="Next row" disabled={at >= 0 && at === rows.length - 1} onClick={() => model.step(1)}>
              ↓
            </button>
            <button type="button" class="open" disabled={!row} onClick={() => row && model.press(row.path)}>
              {row?.dir ? (row.open ? "Close" : "Open") : "Open"}
            </button>
          </>
        )}
        <button type="button" class="reload" aria-label="Reload" onClick={() => void model.refresh()}>
          ↻
        </button>
      </div>
    </div>
  );
}

/** 木では ↓ j で下、↑ k で上、→ l で開く、← h で閉じる、Enter で見る。ファイルを見ている間は、Esc で木に戻る。 */
export function pressFileTreeKey(model: FileTree, event: KeyboardEvent): void {
  if (event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
  if (model.state.get().preview) {
    if (event.key !== "Escape") return;
    event.preventDefault();
    model.back();
    return;
  }
  const act = KEYS[event.key];
  if (!act) return;
  event.preventDefault();
  act(model);
}

const KEYS: Readonly<Record<string, (model: FileTree) => void>> = {
  ArrowDown: (model) => model.step(1),
  j: (model) => model.step(1),
  ArrowUp: (model) => model.step(-1),
  k: (model) => model.step(-1),
  ArrowRight: (model) => model.expand(),
  l: (model) => model.expand(),
  ArrowLeft: (model) => model.collapse(),
  h: (model) => model.collapse(),
  Enter: (model) => {
    const { picked } = model.state.get();
    if (picked !== null) model.press(picked);
  },
};

/** 木の中身。`showPath` は、見出しのない狭い画面で、どのフォルダかを上に出す。 */
export function FileTreeBody({ model, machine, showPath }: { readonly model: FileTree; readonly machine: string; readonly showPath: boolean }) {
  const { folder, preview } = useStore(model.state);
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => model.open(), [model]);

  // 押した行は、木とプレビューを入れ替えるときに消える。キー（Esc など）が迷子にならないように、受け取り先を残す。
  const previewing = preview?.path ?? null;
  useLayoutEffect(() => {
    const here = body.current;
    if (here && !here.contains(document.activeElement)) here.focus({ preventScroll: true });
  }, [previewing]);

  return (
    <div class="file-tree-body" ref={body} tabIndex={-1}>
      {preview?.kind === "text" ? (
        <PreviewBody preview={preview} machine={folder.on ?? machine} showPath={showPath} retry={() => void model.refresh()} />
      ) : (
        <TreeBody model={model} machine={machine} showPath={showPath} />
      )}
    </div>
  );
}

function TreeBody({ model, machine, showPath }: { readonly model: FileTree; readonly machine: string; readonly showPath: boolean }) {
  const { folder, root, rows, limited, offline, picked } = useStore(model.state);
  const list = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (picked === null) return;
    list.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [picked]);

  if (root.kind === "reading") {
    return (
      <div class="state" role="status">
        <div class="box">
          <span>Reading files…</span>
        </div>
      </div>
    );
  }
  if (root.kind === "failed") {
    return (
      <div class="state">
        <div class="box">
          <span class="err">Couldn't read the folder. {PROBLEMS[root.problem]}</span>
          <code>{folder.path}</code>
          <span>Machine: {folder.on ?? machine}</span>
          <button type="button" class="btn" onClick={() => void model.refresh()}>
            Read again
          </button>
        </div>
      </div>
    );
  }

  return (
    <div class="file-tree">
      {showPath && <div class="file-tree-path">{homeOf(folder.path)}</div>}
      {offline && <div class="git-note">Not connected to the machine. This is the folder read earlier.</div>}
      {rows.length === 0 ? (
        <div class="state">
          <div class="box">
            <span>No files in this folder</span>
          </div>
        </div>
      ) : (
        <div class="file-rows" ref={list} role="tree" aria-label="Files">
          {rows.map((row) => (
            <Row key={row.path} row={row} selected={picked === row.path} press={() => model.press(row.path)} />
          ))}
        </div>
      )}
      {limited && <div class="git-note">Showing the first {MAX_FOLDER_ENTRIES} entries per folder and {MAX_TREE_ROWS.toLocaleString("en")} in all</div>}
    </div>
  );
}

/** 読み取りだけの文字のプレビュー。書き換えはできない。 */
function PreviewBody({
  preview,
  machine,
  showPath,
  retry,
}: {
  readonly preview: Extract<Previewing, { kind: "text" }>;
  readonly machine: string;
  readonly showPath: boolean;
  readonly retry: () => void;
}) {
  const { load, lines, name, path } = preview;
  if (load.kind === "failed") {
    const why =
      load.problem === "notText"
        ? "Binary file · no text preview"
        : load.problem === "tooBig"
          ? `Over ${Math.round(MAX_PREVIEW_BYTES / 1024)} KB, so it won't be read.`
          : (PROBLEMS[load.problem] ?? "The machine couldn't read it.");
    return (
      <div class="state">
        <div class="box">
          <span class="err">{why}</span>
          <code>{path}</code>
          <span>Machine: {machine}</span>
          <button type="button" class="btn" onClick={retry}>
            Read again
          </button>
        </div>
      </div>
    );
  }
  if (load.kind !== "read") {
    return (
      <div class="state" role="status">
        <div class="box">
          <span>{load.kind === "stopped" ? "Stopped reading." : `Reading ${name}…`}</span>
        </div>
      </div>
    );
  }
  const { text, cut } = load.value;
  return (
    <div class="file-preview">
      {showPath && <div class="file-tree-path">{path}</div>}
      <pre class="file-code">
        {lines ? <CodeLines lines={lines} /> : text}
      </pre>
      {cut && <div class="git-note">Showing the first {MAX_PREVIEW_CHARS.toLocaleString("en")} characters</div>}
    </div>
  );
}

/** 色付きの行。HTML のビューアーの Source でも使う。 */
export function CodeLines({ lines }: { readonly lines: readonly (readonly StyledSpan[])[] }) {
  return (
    <>
      {lines.map((line, at) => (
        <Line key={at} line={line} />
      ))}
    </>
  );
}

function Line({ line }: { readonly line: readonly StyledSpan[] }) {
  return (
    <>
      {line.map((span, at) => (
        <span
          key={at}
          style={{
            color: span.color ?? undefined,
            fontStyle: span.italic ? "italic" : undefined,
            fontWeight: span.bold ? "bold" : undefined,
            textDecoration: span.underline ? "underline" : span.strike ? "line-through" : undefined,
          }}
        >
          {span.content}
        </span>
      ))}
      {"\n"}
    </>
  );
}

function Row({ row, selected, press }: { readonly row: TreeRow; readonly selected: boolean; readonly press: () => void }) {
  const { name, dir, depth, open, reading, problem, mark } = row;
  return (
    <button
      type="button"
      class="file-row"
      role="treeitem"
      aria-level={depth + 1}
      aria-expanded={dir ? open : undefined}
      aria-selected={selected}
      style={{ paddingInlineStart: `${8 + depth * 14}px` }}
      onClick={press}
    >
      <span class="twist">{dir && <Icon name={open ? "down" : "right"} />}</span>
      <span class="kind">
        <Icon name={dir ? "folder" : "document"} />
      </span>
      <span class="file-name">{name}</span>
      {reading && <span class="note">reading…</span>}
      {problem && <span class="note err">{SHORT[problem] ?? "can't read"}</span>}
      {mark && (
        <span class="file-mark" data-mark={mark}>
          {mark}
        </span>
      )}
    </button>
  );
}
