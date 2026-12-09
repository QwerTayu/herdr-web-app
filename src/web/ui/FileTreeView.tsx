import { useEffect, useLayoutEffect, useRef } from "preact/hooks";
import "../file-tree.css";
import type { LoadProblem } from "../file-load.ts";
import { type FileTree, MAX_TREE_ROWS, type TreeRow } from "../file-tree.ts";
import { MAX_FOLDER_ENTRIES } from "../../protocol/index.ts";
import { useStore } from "../store.ts";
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

/** 広い画面の見出し。 */
export function FileTreeHead({ model }: { readonly model: FileTree }) {
  const { folder } = useStore(model.state);
  return (
    <>
      <span class="name">Files</span>
      <small>{homeOf(folder.path)}</small>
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
  const { rows, picked } = useStore(model.state);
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

/** ↓ j で下、↑ k で上、→ l でフォルダを開く、← h で閉じる、Enter で押す。 */
export function pressFileTreeKey(model: FileTree, event: KeyboardEvent): void {
  if (event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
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
  const { folder, root, rows, limited, offline, picked } = useStore(model.state);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => model.open(), [model]);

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
