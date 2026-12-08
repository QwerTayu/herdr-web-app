import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { Change, Diff, FilePlace } from "../../protocol/index.ts";
import { type Chip, type GitGraph, type GitGraphState, type GraphProblem, type GraphRow, matches, type Picked, type Reading, WORK } from "../git-graph.ts";
import { useStore } from "../store.ts";
import "../git-graph.css";

// Herdr アプリの git-graph と同じに見せる。履歴は、見えている行と、その前後だけを描く。
// 線の色は、端末のテーマ（dark-modern）の ANSI の色を、アプリと同じ順に使う。

const COLORS = ["#3b8eea", "#d670d6", "#23d18b", "#f5f543", "#29b8db", "#f14c4c", "#2472c8", "#bc3fbc", "#0dbc79", "#e5e510", "#11a8cd", "#cd3131"];
const TAG = "#e5e510";
const LANE = 14;
const PAD = 10;
const DOT = 4;
/** 見えている行の前後に、余分に描く行の数。 */
const OVERSCAN = 12;

const colorOf = (index: number): string => COLORS[index % COLORS.length] ?? "#3b8eea";

/** 広い画面の見出し。 */
export function GitGraphHead({ model }: { model: GitGraph }) {
  const state = useStore(model.state);
  return (
    <>
      <span class="name">Git Graph</span>
      <small>{homeOf(state.root ?? state.folder.path)}</small>
      <span class="tools git-tools">
        <BranchPicker model={model} state={state} className="hb" />
        <SearchField model={model} state={state} className="hb" />
        {state.query.trim() && <Hits model={model} state={state} />}
        <button type="button" class="hb" aria-label="Reload" onClick={() => void model.refresh()}>
          ↻
        </button>
      </span>
    </>
  );
}

/** 指で使う画面の下の帯に、端末のキーの代わりに出す。決めたことの 7。 */
export function GitGraphKeys({ model }: { model: GitGraph }) {
  const state = useStore(model.state);
  const searching = state.query.trim() !== "";
  return (
    <div
      class="keys viewer-keys git-keys"
      role="toolbar"
      aria-label="Viewer controls"
      onMouseDown={(event) => {
        // 入力欄と選ぶ欄のほかは、押してもフォーカスを動かさない。
        if (!(event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement)) event.preventDefault();
      }}
    >
      <div class="grow">
        <BranchPicker model={model} state={state} className="" />
        <SearchField model={model} state={state} className="" />
        <button type="button" aria-label={searching ? "Previous match" : "Row up"} onClick={() => model.step(-1)}>
          ↑
        </button>
        <button type="button" aria-label={searching ? "Next match" : "Row down"} onClick={() => model.step(1)}>
          ↓
        </button>
      </div>
    </div>
  );
}

/** ↓ j で下、↑ k で上の行、Esc で戻る、/ で検索。入力欄に打っている間は、何もしない。 */
export function pressGitKey(model: GitGraph, event: KeyboardEvent): void {
  if (event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
  if (event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement) return;
  const act = KEYS[event.key];
  if (!act) return;
  event.preventDefault();
  act(model, event.currentTarget instanceof Element ? event.currentTarget : null);
}

const KEYS: Readonly<Record<string, (model: GitGraph, slot: Element | null) => void>> = {
  ArrowDown: (model) => model.step(1),
  j: (model) => model.step(1),
  ArrowUp: (model) => model.step(-1),
  k: (model) => model.step(-1),
  Escape: (model) => model.back(),
  "/": (_, slot) => focusSearch(slot),
};

/**
 * 検索欄にフォーカスする。iPhone には見出しがなく、指で使う狭い場所では見出しの検索欄が隠れているので、
 * 見えていなければ下の帯の検索欄にする。帯に出るのは、打つ先のビューアーの分だけ。
 */
function focusSearch(slot: Element | null): void {
  const inHead = slot?.querySelector<HTMLInputElement>(".git-search");
  if (inHead && inHead.getClientRects().length > 0) return inHead.focus();
  document.querySelector<HTMLInputElement>(".git-keys .git-search")?.focus();
}

type ToolProps = { readonly model: GitGraph; readonly state: GitGraphState; readonly className: string };

function BranchPicker({ model, state: { branches, branch }, className }: ToolProps) {
  const group = (remote: boolean, label: string) => {
    const shown = branches.filter((each) => each.remote === remote);
    return (
      shown.length > 0 && (
        <optgroup label={label}>
          {shown.map(({ ref, name }) => (
            <option key={ref} value={ref}>
              {name}
            </option>
          ))}
        </optgroup>
      )
    );
  };
  return (
    <select
      class={`${className} git-branch`}
      aria-label="Branch"
      value={branch ?? ""}
      onChange={({ currentTarget }) => model.chooseBranch(branches.find(({ ref }) => ref === currentTarget.value)?.ref ?? null)}
    >
      <option value="">All branches</option>
      {group(false, "Local")}
      {group(true, "Remote")}
    </select>
  );
}

/** Enter で次の合う行、Shift+Enter で前、Esc で消す。 */
function SearchField({ model, state: { query }, className }: ToolProps) {
  return (
    <input
      type="search"
      class={`${className} git-search`}
      aria-label="Search"
      placeholder="Search"
      title="Message, author, hash, branch"
      enterKeyHint="search"
      autocomplete="off"
      spellcheck={false}
      value={query}
      onInput={({ currentTarget }) => model.search(currentTarget.value)}
      onKeyDown={(event) => {
        if (event.isComposing) return;
        if (event.key === "Enter") model.step(event.shiftKey ? -1 : 1);
        else if (event.key === "Escape") model.search("");
        else return;
        event.preventDefault();
      }}
    />
  );
}

function Hits({ model, state }: Omit<ToolProps, "className">) {
  const { graph, query } = state;
  const count = graph.kind === "read" ? graph.rows.filter((row) => matches(row, query)).length : 0;
  return (
    <span class="git-hits">
      <span class="hnum">{count} found</span>
      <button type="button" class="hb" aria-label="Previous match" onClick={() => model.step(-1)}>
        ↑
      </button>
      <button type="button" class="hb" aria-label="Next match" onClick={() => model.step(1)}>
        ↓
      </button>
    </span>
  );
}

const PROBLEMS: Readonly<Record<GraphProblem, string>> = {
  noRepo: "Couldn't open the git repository.",
  unreachable: "Can't reach the machine behind core.",
  offline: "Not connected to the machine. It will reload once connected.",
  failed: "git couldn't read it.",
};

export function GitProblemBox({
  problem,
  message,
  folder,
  machine,
  retry,
}: {
  readonly problem: GraphProblem;
  readonly message: string;
  readonly folder: FilePlace;
  readonly machine: string;
  readonly retry: () => void;
}) {
  return (
    <div class="state">
      <div class="box">
        <span class="err">{PROBLEMS[problem]}</span>
        {message && <code>{message}</code>}
        <code>{folder.path}</code>
        <span>Machine: {folder.on ?? machine}</span>
        <button type="button" class="btn" onClick={retry}>
          Read again
        </button>
      </div>
    </div>
  );
}

export function GitGraphBody({ model, machine }: { model: GitGraph; machine: string }) {
  const state = useStore(model.state);
  useEffect(() => model.open(), [model]);
  const { graph, picked, folder } = state;
  if (graph.kind === "reading") {
    return (
      <div class="state" role="status">
        <div class="box">
          <span>Reading history…</span>
        </div>
      </div>
    );
  }
  if (graph.kind === "failed") {
    return <GitProblemBox problem={graph.problem} message={graph.message} folder={folder} machine={machine} retry={() => void model.refresh()} />;
  }
  return (
    <div class="git" data-picked={picked !== null}>
      {state.offline && <div class="git-note">Not connected to the machine. This is the history read earlier.</div>}
      <History model={model} rows={graph.rows} width={graph.width} query={state.query} picked={picked?.id ?? null} />
      {picked && <Detail model={model} picked={picked} />}
    </div>
  );
}

type HistoryProps = {
  readonly model: GitGraph;
  readonly rows: readonly GraphRow[];
  readonly width: number;
  readonly query: string;
  readonly picked: string | null;
};

/** 見えている行と、その前後だけを描く。行の高さは決まっているので、スクロールの位置から、描く行が決まる。 */
function History({ model, rows, width, query, picked }: HistoryProps) {
  const scroller = useRef<HTMLDivElement>(null);
  const height = useRowHeight();
  /** 見えているいちばん上の行と、見える行の数。 */
  const [seen, setSeen] = useState({ first: 0, count: 40 });
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    const measure = () => {
      const next = { first: Math.floor(element.scrollTop / height), count: Math.ceil(element.clientHeight / height) + 1 };
      setSeen((before) => (before.first === next.first && before.count === next.count ? before : next));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    element.addEventListener("scroll", measure, { passive: true });
    return () => {
      observer.disconnect();
      element.removeEventListener("scroll", measure);
    };
  }, [height]);
  // 次と前で選んだ行が隠れていたら、見える所までスクロールする。
  useLayoutEffect(() => {
    const element = scroller.current;
    const at = rows.findIndex(({ id }) => id === picked);
    if (!element || at < 0) return;
    const top = at * height;
    if (top < element.scrollTop) element.scrollTop = top;
    else if (top + height > element.scrollTop + element.clientHeight) element.scrollTop = top + height - element.clientHeight;
  }, [picked, rows, height]);
  const searching = query.trim() !== "";
  const hits = useMemo(() => (searching ? new Set(rows.filter((row) => matches(row, query)).map(({ id }) => id)) : null), [rows, query, searching]);
  const start = Math.max(0, seen.first - OVERSCAN);
  const end = Math.min(rows.length, seen.first + seen.count + OVERSCAN);
  const graphWidth = PAD + width * LANE + 6;
  return (
    <div class="git-list" ref={scroller} role="listbox" aria-label="Commits">
      <div class="git-rows" style={{ height: `${rows.length * height}px` }}>
        {rows.slice(start, end).map((row, offset) => (
          <div
            key={row.id}
            class="git-row"
            role="option"
            aria-selected={row.id === picked}
            data-kind={row.kind}
            data-hit={hits ? hits.has(row.id) : undefined}
            style={{ top: `${(start + offset) * height}px`, height: `${height}px` }}
            onClick={() => model.pick(row.id)}
          >
            <Lines row={row} width={graphWidth} height={height} />
            {row.chips.length > 0 && (
              <span class="chips">
                {row.chips.map((chip) => (
                  <ChipView key={`${chip.kind}:${chip.text}`} chip={chip} color={colorOf(row.color)} />
                ))}
              </span>
            )}
            <span class="subject">{row.subject}</span>
            <span class="author">{row.author}</span>
            <span class="date">{row.date}</span>
            <span class="short">{row.short}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

/** 指で使う画面では、押せる高さにする。style.css の `--row` と同じ決め方。 */
function useRowHeight(): number {
  return useMemo(() => (matchMedia("(any-pointer: coarse)").matches ? 34 : 24), []);
}

/**
 * 1 行ぶんの線と丸。上半分は行の上端から丸の高さへ、下半分は丸の高さから下端へ。列が変わるときは曲線で結ぶ。
 * マージとまだコミットしていない変更の丸は、中を塗らない輪にして、入る線と出る線を輪の手前で止める。
 */
function Lines({ row, width, height }: { row: GraphRow; width: number; height: number }) {
  const mid = height / 2;
  const x = (lane: number) => PAD + lane * LANE + LANE / 2;
  const hollow = row.kind !== "commit";
  const path = (from: number, to: number, y0: number, y1: number) => {
    if (from === to) return `M${x(from)} ${y0}V${y1}`;
    const half = (y0 + y1) / 2;
    return `M${x(from)} ${y0}C${x(from)} ${half} ${x(to)} ${half} ${x(to)} ${y1}`;
  };
  const center = x(row.lane);
  return (
    <svg class="lines" width={width} height={height} aria-hidden="true">
      {row.top.map(({ from, to, color }) => (
        <path key={`t${from}-${to}`} d={path(from, to, 0, hollow && to === row.lane ? mid - DOT : mid)} stroke={colorOf(color)} />
      ))}
      {row.bottom.map(({ from, to, color }) => (
        <path key={`b${from}-${to}`} d={path(from, to, hollow && from === row.lane ? mid + DOT : mid, height)} stroke={colorOf(color)} />
      ))}
      {row.kind === "work" ? (
        <circle class="work" cx={center} cy={mid} r={DOT} />
      ) : row.kind === "merge" ? (
        <circle cx={center} cy={mid} r={DOT} fill="none" stroke={colorOf(row.color)} />
      ) : (
        <circle cx={center} cy={mid} r={DOT} fill={colorOf(row.color)} />
      )}
    </svg>
  );
}

/** 今のブランチは塗りつぶし、ローカルは枝、リモートは雲、タグは札の絵。 */
function ChipView({ chip, color }: { chip: Chip; color: string }) {
  const edge = chip.kind === "tag" ? TAG : color;
  const head = chip.kind === "branch" && chip.head;
  const icon = chip.kind === "tag" ? "tag" : chip.kind === "remote" ? "cloud" : head ? "check" : "branch";
  return (
    <span class="chip" data-kind={chip.kind} data-head={head} style={{ "--edge": edge }}>
      <span class="own">
        <ChipIcon name={icon} />
        <span class="text">{chip.text}</span>
      </span>
      {chip.kind === "branch" &&
        chip.remotes.map((remote) => (
          <span key={remote} class="remote">
            <ChipIcon name="cloud" />
            {remote}
          </span>
        ))}
    </span>
  );
}

const CHIP_ICONS: Readonly<Record<string, string>> = {
  branch: "M4.5 5.1v5.8M11.5 6.6c0 2.6-2.2 3.4-7 4.3",
  check: "M3 8.5l3.2 3.2L13 4.8",
  cloud: "M4.6 12.5h7a3 3 0 0 0 .4-5.97A4.2 4.2 0 0 0 3.9 7.4 2.6 2.6 0 0 0 4.6 12.5z",
  tag: "M2.5 2.5h5.2l6 6-5.2 5.2-6-6z",
};

function ChipIcon({ name }: { name: string }) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d={CHIP_ICONS[name]} />
      {name === "branch" && (
        <>
          <circle cx="4.5" cy="3.5" r="1.6" />
          <circle cx="4.5" cy="12.5" r="1.6" />
          <circle cx="11.5" cy="5" r="1.6" />
        </>
      )}
    </svg>
  );
}

/** 選んだ行の中身。ファイルを押すと、その差分に替わる。 */
function Detail({ model, picked }: { model: GitGraph; picked: Picked }) {
  if (picked.file) return <DiffView model={model} change={picked.file.change} diff={picked.file.diff} />;
  const { detail } = picked;
  const info = detail.kind === "read" ? detail.value.info : null;
  const isWork = picked.id === WORK;
  return (
    <section class="git-detail" aria-label="Commit details">
      <header class="git-info">
        <div class="git-message">{isWork ? "Uncommitted changes" : (info?.message ?? "Reading…")}</div>
        <div class="meta">{isWork ? "Working tree vs HEAD" : info && `${info.author} · ${info.date}`}</div>
        {info && <div class="meta hash">{info.hash}</div>}
        <button type="button" class="git-close" aria-label="Close" onClick={() => model.back()}>
          ×
        </button>
      </header>
      <div class="git-files">
        {detail.kind === "failed" && <div class="git-note err">{detail.message}</div>}
        {detail.kind === "read" && detail.value.changes.length === 0 && <div class="git-note">No changed files.</div>}
        {detail.kind === "read" &&
          detail.value.changes.map((change) => <FileRow key={change.path} change={change} open={() => model.openFile(change)} />)}
      </div>
    </section>
  );
}

export function FileRow({
  change: { status, path, lines },
  open,
  selected,
  untracked = "U",
}: {
  readonly change: Change;
  readonly open: () => void;
  readonly selected?: boolean;
  readonly untracked?: string;
}) {
  const slash = path.lastIndexOf("/", path.endsWith("/") ? path.length - 2 : path.length);
  return (
    <button
      type="button"
      class="git-file"
      role={selected === undefined ? undefined : "option"}
      aria-selected={selected}
      data-status={status}
      onClick={open}
    >
      <span class="status">{status === "?" ? untracked : status}</span>
      <span class="file">{path.slice(slash + 1)}</span>
      <span class="folder">{slash > 0 ? path.slice(0, slash) : ""}</span>
      {lines && (
        <>
          <span class="added">+{lines.added}</span>
          <span class="deleted">−{lines.deleted}</span>
        </>
      )}
    </button>
  );
}

const DIFF_NOTES: Readonly<Record<Exclude<Diff["kind"], "lines">, string>> = {
  binary: "Binary file.",
  none: "No changes in this file.",
  nested: "A nested repository not added to git yet. Can't show a diff.",
  notFile: "Not a regular file. Can't show a diff.",
};

/** 差分の本体。git-graph と changes の両方で使う。 */
export function DiffContent({ diff }: { readonly diff: Reading<Diff> }) {
  return (
    <div class="git-diff">
      {diff.kind === "reading" && <div class="git-note">Reading…</div>}
      {diff.kind === "failed" && <div class="git-note err">{diff.message}</div>}
      {diff.kind === "read" && diff.value.kind !== "lines" && <div class="git-note">{DIFF_NOTES[diff.value.kind]}</div>}
      {diff.kind === "read" && diff.value.kind === "lines" && (
        <>
          {diff.value.lines.map((line, index) => (
            <div key={index} class="line" data-kind={lineKind(line)}>
              {line.replaceAll("\t", "    ") || " "}
            </div>
          ))}
          {diff.value.cut && <div class="git-note">Too long; the rest is omitted.</div>}
        </>
      )}
    </div>
  );
}

function DiffView({ model, change, diff }: { model: GitGraph; change: Change; diff: Reading<Diff> }) {
  return (
    <section class="git-detail" aria-label="Diff">
      <header class="git-bar">
        <button type="button" class="hb" aria-label="Back to the file list" onClick={() => model.back()}>
          ←
        </button>
        <span class="path">{change.path}</span>
      </header>
      <DiffContent diff={diff} />
    </section>
  );
}

function lineKind(line: string): string {
  if (line.startsWith("@@")) return "hunk";
  if (line.startsWith("+")) return "added";
  if (line.startsWith("-")) return "deleted";
  return "same";
}

/** ホームは ~ にする。 */
export function homeOf(path: string): string {
  return path.replace(/^\/(Users|home)\/[^/]+(?=\/|$)/, "~");
}
