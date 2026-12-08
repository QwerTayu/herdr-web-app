import { useEffect, useLayoutEffect, useRef } from "preact/hooks";
import { type Changes, totalsOf } from "../changes.ts";
import { useStore } from "../store.ts";
import { DiffContent, FileRow, GitProblemBox, homeOf } from "./GitGraphView.tsx";

// Herdr アプリの changes と同じに見せる。上に変更ファイルの一覧、下に選んだファイルの差分。
// 差分の描き方とファイル行は GitGraphView と共通。コミット欄は書き換えなので置かない。

/** 広い画面の見出し。 */
export function ChangesHead({ model }: { readonly model: Changes }) {
  const { root, folder, list } = useStore(model.state);
  const files = list.kind === "read" ? list.files : null;
  const totals = files ? totalsOf(files) : null;
  return (
    <>
      <span class="name">Changes</span>
      <small>{homeOf(root ?? folder.path)}</small>
      <span class="tools changes-tools">
        {files && (
          <>
            <span class="hnum changes-count">{countLabel(files.length)}</span>
            {totals && (
              <span class="changes-totals">
                <span class="added">+{totals.added}</span>
                <span class="deleted">−{totals.deleted}</span>
              </span>
            )}
          </>
        )}
        <button type="button" class="hb" aria-label="Reload" onClick={() => void model.refresh()}>
          ↻
        </button>
      </span>
    </>
  );
}

/** 指で使う画面の下の帯に、端末のキーの代わりに出す。 */
export function ChangesKeys({ model }: { readonly model: Changes }) {
  const { list, picked } = useStore(model.state);
  const files = list.kind === "read" ? list.files : null;
  const at = files && picked ? files.findIndex(({ path }) => path === picked.change.path) : -1;
  return (
    <div class="keys viewer-keys changes-keys" role="toolbar" aria-label="Viewer controls" onMouseDown={(event) => event.preventDefault()}>
      <div class="grow">
        {files && files.length > 0 ? (
          <>
            <button type="button" aria-label="Previous file" disabled={at === 0} onClick={() => model.step(-1)}>
              ↑
            </button>
            <span class="num">{at >= 0 ? `${at + 1} / ${files.length}` : countLabel(files.length)}</span>
            <button type="button" aria-label="Next file" disabled={at === files.length - 1} onClick={() => model.step(1)}>
              ↓
            </button>
            <button type="button" class="reload" aria-label="Reload" onClick={() => void model.refresh()}>
              ↻
            </button>
          </>
        ) : files ? (
          <>
            <span class="num">No uncommitted changes</span>
            <button type="button" class="reload" aria-label="Reload" onClick={() => void model.refresh()}>
              ↻
            </button>
          </>
        ) : list.kind === "reading" ? (
          <span class="num">Reading changes…</span>
        ) : (
          <button type="button" aria-label="Reload" onClick={() => void model.refresh()}>
            Reload
          </button>
        )}
      </div>
    </div>
  );
}

/** ↓ j で下、↑ k で上のファイル、Esc で差分を閉じる。 */
export function pressChangesKey(model: Changes, event: KeyboardEvent): void {
  if (event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
  const act = KEYS[event.key];
  if (!act) return;
  event.preventDefault();
  act(model);
}

const KEYS: Readonly<Record<string, (model: Changes) => void>> = {
  ArrowDown: (model) => model.step(1),
  j: (model) => model.step(1),
  ArrowUp: (model) => model.step(-1),
  k: (model) => model.step(-1),
  Escape: (model) => model.close(),
};

export function ChangesBody({ model, machine, showSummary }: { readonly model: Changes; readonly machine: string; readonly showSummary: boolean }) {
  const { list, offline, picked, folder } = useStore(model.state);
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => model.open(), [model]);

  const pickedPath = picked?.change.path ?? null;
  useLayoutEffect(() => {
    if (!pickedPath) return;
    listRef.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [pickedPath]);

  if (list.kind === "reading") {
    return (
      <div class="state" role="status">
        <div class="box">
          <span>Reading changes…</span>
        </div>
      </div>
    );
  }
  if (list.kind === "failed") {
    return <GitProblemBox problem={list.problem} message={list.message} folder={folder} machine={machine} retry={() => void model.refresh()} />;
  }

  const { files, limited } = list;
  const totals = totalsOf(files);
  return (
    <div class="changes">
      {showSummary && (
        <div class="changes-summary">
          <span class="changes-count">{countLabel(files.length)}</span>
          <span class="changes-totals">
            <span class="added">+{totals.added}</span>
            <span class="deleted">−{totals.deleted}</span>
          </span>
        </div>
      )}
      {offline && <div class="git-note">Not connected to the machine. These are the changes read earlier.</div>}
      {files.length === 0 ? (
        <div class="state">
          <div class="box">
            <span>No uncommitted changes</span>
          </div>
        </div>
      ) : (
        <>
          <div class="changes-list" ref={listRef} role="listbox" aria-label="Changed files">
            {files.map((change) => (
              <FileRow
                key={change.path}
                change={change}
                untracked="A"
                selected={picked?.change.path === change.path}
                open={() => model.pick(change.path)}
              />
            ))}
          </div>
          {limited && <div class="git-note">Showing the first 1,000 changed files</div>}
          <section class="changes-diff" aria-label="Diff">
            {picked ? (
              <>
                <header class="git-bar">
                  <span class="path">{picked.change.path}</span>
                  <button type="button" class="hb" aria-label="Close diff" onClick={() => model.close()}>
                    ×
                  </button>
                </header>
                <DiffContent diff={picked.diff} />
              </>
            ) : (
              <div class="git-note">Select a file to view its changes</div>
            )}
          </section>
        </>
      )}
    </div>
  );
}

function countLabel(count: number): string {
  return count === 1 ? "1 file" : `${count} files`;
}
