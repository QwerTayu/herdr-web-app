import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { Space, Terminal } from "../../protocol/index.ts";
import type { Agent } from "../agents.ts";
import { spaceName } from "../layout.ts";
import { homeOf, type Wanted } from "../maker.ts";
import { installedAgents, type MenuRow, menuRows, takesAppKeys, thisWindow } from "../new-menu.ts";
import type { Size } from "../screen.ts";
import { useStore } from "../store.ts";
import type { Workspace } from "../workspace.ts";
import {
  ago,
  type Checkout,
  createWorktree,
  type Exec,
  filterCheckouts,
  findRepo,
  listCheckouts,
  placeOf,
  type Repo,
  spaceOfCheckout,
  tilde,
} from "../worktrees.ts";
import { focusesTerminal, keepFocus } from "./focus.ts";
import { Icon } from "./Icon.tsx";
import { ProgramPicture } from "./Mark.tsx";

// Herdr アプリのタブの段の「+」と同じメニュー（mods/new-menu）と、worktree の小窓（mods/worktree）。
// 広い画面では「+」の下に出し、狭い画面（iPhone）では下から出るシートにする。

/** 足す先の space。一覧から開いたときは null。 */
export type Target = { readonly machine: string; readonly space: Space };

type Overlay =
  | { readonly kind: "menu"; readonly target: Target | null; readonly anchor: DOMRect }
  | { readonly kind: "worktree"; readonly action: "new" | "open"; readonly target: Target };

export type NewMenuControl = {
  /** 「+」を押した。もう開いていればClose。 */
  readonly toggle: (target: Target | null, button: Element) => void;
  readonly isOpen: boolean;
  /** 画面の終わりに置く。 */
  readonly overlay: ComponentChildren;
};

/** 指で押す画面（iPhone・iPad）。ソフトキーボードに Esc がないので、押してClose・作るボタンを出す。 */
const touch = (): boolean => matchMedia("(any-pointer: coarse)").matches;

/** Cmd+T と Cmd+N を受ける窓か。開いている間は変わらないので、初めに 1 度だけ調べる。 */
let appKeysCache: boolean | null = null;
const appKeys = (): boolean => (appKeysCache ??= takesAppKeys(thisWindow()));

export function useNewMenu(workspace: Workspace): NewMenuControl {
  const [overlay, setOverlay] = useState<Overlay | null>(null);
  const wide = useStore(workspace.wide);
  /** 開く前にフォーカスがあったもの。閉じたら戻す。 */
  const before = useRef<HTMLElement | null>(null);

  const open = (next: Overlay) => {
    if (!overlay) before.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setOverlay(next);
  };
  /** 何も選ばずに閉じた。前に打っていた端末に戻る。 */
  const close = () => {
    setOverlay(null);
    const back = before.current;
    before.current = null;
    if (back?.isConnected) back.focus();
  };
  /**
   * 足して開く。`shows` が false なら、足すだけで画面は動かさない。
   * 時間のかかる worktree を待たずに小窓を閉じた人は、もう別のことをしている。
   */
  const make = (wanted: Wanted, shows = true) => {
    if (shows) {
      setOverlay(null);
      before.current = null;
    }
    void workspace.maker.make(wanted, newTerminalSize(workspace), shows).then((made) => {
      if (made && shows && focusesTerminal()) workspace.panes.active?.focus();
    });
  };
  const actions: Actions = {
    terminal: (target) => make({ kind: "tab", machine: target.machine, space: target.space, folder: folderFor(workspace, target), agent: null }),
    agent: (target, agent) => make({ kind: "tab", machine: target.machine, space: target.space, folder: folderFor(workspace, target), agent }),
    space: (machine, target) => make({ kind: "space", machine, folder: target?.machine === machine ? folderFor(workspace, target) : null }),
    worktree: (target, action) => setOverlay({ kind: "worktree", action, target }),
  };

  useAppKeys(workspace, actions, (target) => open({ kind: "menu", target, anchor: new DOMRect(16, 16, 0, 0) }), overlay !== null);

  return {
    isOpen: overlay?.kind === "menu",
    toggle(target, button) {
      if (overlay?.kind === "menu") return close();
      open({ kind: "menu", target, anchor: button.getBoundingClientRect() });
      if (target) workspace.agents.refresh(machineOf(workspace, target.machine));
    },
    overlay:
      overlay?.kind === "menu" ? (
        <Menu workspace={workspace} target={overlay.target} anchor={overlay.anchor} sheet={!wide} close={close} actions={actions} />
      ) : overlay?.kind === "worktree" ? (
        <WorktreeDialog workspace={workspace} target={overlay.target} action={overlay.action} sheet={!wide} close={close} make={make} />
      ) : null,
  };
}

type Actions = {
  readonly terminal: (target: Target) => void;
  readonly agent: (target: Target, agent: Agent) => void;
  readonly space: (machine: string, target: Target | null) => void;
  readonly worktree: (target: Target, action: "new" | "open") => void;
};

/**
 * Mac の、アプリとして入れた Chrome の窓でだけ、Cmd+T で Terminal、Cmd+N で New space。
 * `overlay` が開いている間は受けるだけで何もしない。小窓に入れかけた名前を捨てて作り始めない。
 */
function useAppKeys(workspace: Workspace, actions: Actions, openMenu: (target: Target | null) => void, overlay: boolean): void {
  const latest = useRef({ actions, openMenu, overlay });
  latest.current = { actions, openMenu, overlay };
  useEffect(() => {
    if (!appKeys()) return;
    const listener = (event: KeyboardEvent) => {
      if (!event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      if (event.code !== "KeyT" && event.code !== "KeyN") return;
      // 先に止める。長押しの 2 回目以降（repeat）も、ブラウザや端末に漏らさない。
      event.preventDefault();
      event.stopPropagation();
      const { actions, openMenu, overlay } = latest.current;
      if (event.repeat || overlay) return;
      const { opened } = workspace.state.get();
      const place = opened?.kind === "view" ? opened.view.place : null;
      const target = place && { machine: place.machine, space: place.space };
      if (event.code === "KeyT") {
        if (target) actions.terminal(target);
      } else if (target) {
        actions.space(target.machine, target);
      } else if (workspace.machines.length === 1 && workspace.machines[0]) {
        actions.space(workspace.machines[0].name, null);
      } else {
        openMenu(null);
      }
    };
    addEventListener("keydown", listener, { capture: true });
    return () => removeEventListener("keydown", listener, { capture: true });
  }, [workspace]);
}

/** 中で止まるフォーカスの行き先。 */
const STOPS = "button:not(:disabled), input:not(:disabled)";

/**
 * 開いている間は、フォーカスを中に閉じ込める。抜けると、後ろの端末に移り、
 * メニューを開いたまま打った文字や Esc が端末に届いてしまう。行き先がなければ、器そのものに戻す。
 */
function trapTab(root: HTMLElement | null, event: KeyboardEvent): void {
  if (event.key !== "Tab" || !root) return;
  event.preventDefault();
  const stops = [...root.querySelectorAll<HTMLElement>(STOPS)];
  if (stops.length === 0) return root.focus({ preventScroll: true });
  const at = stops.indexOf(document.activeElement as HTMLElement);
  const next = event.shiftKey ? (at < 0 ? stops.length - 1 : at - 1) : at + 1;
  stops[(next + stops.length) % stops.length]?.focus();
}

/** 「+」のボタン。 */
export function NewButton({ control, target }: { control: NewMenuControl; target: Target | null }) {
  return (
    <button
      type="button"
      class="new"
      aria-label="New"
      aria-haspopup="menu"
      aria-expanded={control.isOpen}
      onMouseDown={keepFocus}
      onClick={(event) => control.toggle(target, event.currentTarget)}
    >
      <Icon name="plus" />
    </button>
  );
}

type MenuProps = {
  readonly workspace: Workspace;
  readonly target: Target | null;
  readonly anchor: DOMRect;
  readonly sheet: boolean;
  readonly close: () => void;
  readonly actions: Actions;
};

/** 広い画面では幅 250 のメニュー、狭い画面では下から出るシート。アプリと同じ英語の文字。 */
function Menu({ workspace, target, anchor, sheet, close, actions }: MenuProps) {
  const checks = useStore(workspace.agents.state);
  const { sources } = useStore(workspace.state);
  const root = useRef<HTMLDivElement>(null);
  const check = target ? (checks.get(target.machine) ?? { installed: null, checking: false, failed: false }) : { installed: null, checking: false, failed: false };
  const digits = !sheet && matchMedia("(any-pointer: fine)").matches;
  const machines = sources.map(({ name, online }) => ({ name, online }));
  const rows = menuRows({ machine: target?.machine ?? null, check, machines, appKeys: appKeys(), digits });

  // 開いている間は、端末に打たない。キーはメニューが受ける。
  useLayoutEffect(() => root.current?.focus({ preventScroll: true }), []);

  const keyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      return close();
    }
    if (target && !event.ctrlKey && !event.metaKey && !event.altKey && /^[1-9]$/.test(event.key)) {
      const agent = installedAgents(check)[Number(event.key) - 1];
      if (agent) {
        event.preventDefault();
        return actions.agent(target, agent);
      }
    }
    trapTab(root.current, event);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const buttons = [...(root.current?.querySelectorAll<HTMLButtonElement>("button.item:not(:disabled)") ?? [])];
      const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
      const next = event.key === "ArrowDown" ? at + 1 : at < 0 ? buttons.length - 1 : at - 1;
      buttons[(next + buttons.length) % buttons.length]?.focus();
    }
  };

  const terminals = sources.find(({ name }) => name === target?.machine)?.terminals ?? [];
  const title = target ? `Add to ${spaceName(target.space, terminals)}` : "Open a space to add things to it";
  const left = Math.max(8, Math.min(anchor.left, innerWidth - 250 - 8));
  const top = anchor.bottom + 4;
  return (
    <>
      <div class={sheet ? "scrim" : "scrim clear"} onClick={close} />
      <div
        ref={root}
        class={sheet ? "menu sheet" : "menu"}
        role="menu"
        aria-label="New"
        tabIndex={-1}
        style={sheet ? undefined : { left: `${left}px`, top: `${top}px`, maxHeight: `${innerHeight - top - 8}px` }}
        onKeyDown={keyDown}
      >
        {sheet && <p class="sheet-title">{title}</p>}
        {rows.map((row, i) => (
          <MenuItem key={i} row={row} target={target} actions={actions} />
        ))}
        {sheet && (
          <button type="button" class="close" onClick={close}>
            Close
          </button>
        )}
      </div>
    </>
  );
}

function MenuItem({ row, target, actions }: { row: MenuRow; target: Target | null; actions: Actions }) {
  const item = (icon: ComponentChildren, label: string, hint: string, enabled: boolean, act: () => void) => (
    <button type="button" class="item" role="menuitem" disabled={!enabled} onMouseDown={keepFocus} onClick={act}>
      <span class="icon">{icon}</span>
      <span class="label">{label}</span>
      {hint && <span class="tail">{hint}</span>}
    </button>
  );
  switch (row.kind) {
    case "terminal":
      return item(<Icon name="terminal" />, "Terminal", row.hint, row.enabled, () => target && actions.terminal(target));
    case "caption":
      return <p class="caption">{row.label}</p>;
    case "agent":
      return item(<ProgramPicture program={row.agent} />, row.agent.name, row.hint, row.enabled, () => target && actions.agent(target, row.agent));
    case "agents":
      return item(<Icon name="list" />, "Start an agent", "", false, () => {});
    case "note":
      return (
        <p class="note" role="status">
          {row.busy && <i class="spin" aria-hidden="true" />}
          {row.text}
        </p>
      );
    case "separator":
      return <hr />;
    case "space":
      return item(<Icon name="plus" />, row.label, row.hint, row.enabled, () => actions.space(row.machine, target));
    case "worktree":
      return item(
        <Icon name="branch" />,
        row.action === "new" ? "New worktree…" : "Open worktree…",
        "",
        row.enabled,
        () => target && actions.worktree(target, row.action),
      );
  }
}

type DialogProps = {
  readonly workspace: Workspace;
  readonly target: Target;
  readonly action: "new" | "open";
  readonly sheet: boolean;
  readonly close: () => void;
  /** 足して開く。メニューから足すときと同じ道を通り、できた端末に打てるようになる。`shows` が false なら、画面は動かさない。 */
  readonly make: (wanted: Wanted, shows?: boolean) => void;
};

/** アプリの worktree の小窓と同じ。New は、ブランチの名前から作って space にする。Open は、チェックアウトを選んで開く。 */
function WorktreeDialog({ workspace, target, action, sheet, close, make }: DialogProps) {
  const machine = machineOf(workspace, target.machine);
  const exec: Exec = (argv, options) => machine.exec(argv, options);
  const { sources } = useStore(workspace.state);
  const source = sources.find(({ name }) => name === target.machine);
  const [home, setHome] = useState("");
  const [folder, setFolder] = useState<string | null>(null);
  /** undefined は読んでいるところ、null は git の外。 */
  const [repo, setRepo] = useState<Repo | null | undefined>(undefined);
  const [checkouts, setCheckouts] = useState<readonly Checkout[] | undefined>(undefined);
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [at, setAt] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLDivElement>(null);
  /** この小窓がまだ開いているか。`git worktree add` は 10 分かかることがあり、その間に閉じられる。 */
  const live = useRef(true);
  useEffect(() => () => void (live.current = false), []);

  useEffect(() => {
    void (async () => {
      try {
        const found = await homeOf(machine);
        const start = folderFor(workspace, target) ?? found;
        if (!live.current) return;
        setHome(found ?? "");
        setFolder(start);
        const repo = start === null ? null : await findRepo(exec, start);
        const list = repo && action === "open" ? await listCheckouts(exec, repo) : undefined;
        if (!live.current) return;
        setCheckouts(list);
        setRepo(repo);
      } catch (thrown) {
        if (!live.current) return;
        setRepo(null);
        setError(thrown instanceof Error ? thrown.message : String(thrown));
      }
    })();
  }, []);
  // 読み込み中、git の外、エラーのときは入力欄が出ない。小窓そのものにフォーカスを移し、Esc を受けられるようにする。
  useLayoutEffect(() => (input.current ?? root.current)?.focus({ preventScroll: true }), [repo]);

  const shown = useMemo(() => filterCheckouts(checkouts ?? [], text), [checkouts, text]);
  const terminals = source?.terminals ?? [];
  const spaceOf = (checkout: Checkout) => spaceOfCheckout(checkout, checkouts ?? [], source?.layout?.spaces ?? [], terminals);

  const create = async () => {
    if (busy || !repo) return;
    if (!home) return setError("Can't decide where to create it: this machine's home folder is unknown.");
    setBusy(true);
    setError("");
    try {
      const created = await createWorktree(exec, repo, home, text.trim());
      // 待たずに閉じられていても、作り終えた worktree は space にする。画面だけ動かさない。
      if ("problem" in created) return void (live.current && setError(created.problem));
      make({ kind: "space", machine: target.machine, folder: created.path }, live.current);
    } catch (thrown) {
      if (live.current) setError(thrown instanceof Error ? thrown.message : String(thrown));
    } finally {
      if (live.current) setBusy(false);
    }
  };
  const open = (checkout: Checkout | undefined) => {
    if (!checkout) return;
    const space = spaceOf(checkout);
    if (!space) return make({ kind: "space", machine: target.machine, folder: checkout.path });
    close();
    workspace.openSpace(target.machine, space);
  };
  const keyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      return close();
    }
    trapTab(root.current, event);
    if (event.key === "Enter" && !event.isComposing) {
      event.preventDefault();
      return action === "new" ? void create() : open(shown[at]);
    }
    if (action === "open" && (event.key === "ArrowDown" || event.key === "ArrowUp") && shown.length > 0) {
      event.preventDefault();
      setAt((at + (event.key === "ArrowDown" ? 1 : shown.length - 1)) % shown.length);
    }
  };

  const where = folder ? tilde(folder, home) : "This folder";
  const title = `${action === "new" ? "New" : "Open"} worktree${repo ? ` of ${repo.name}` : ""}`;
  const field = (placeholder: string) => (
    <input
      ref={input}
      class="field"
      value={text}
      placeholder={placeholder}
      autocapitalize="off"
      autoCorrect="off"
      spellcheck={false}
      enterKeyHint={action === "new" ? "go" : "search"}
      aria-label={placeholder}
      onInput={(event) => {
        setText(event.currentTarget.value);
        setError("");
        setAt(0);
      }}
    />
  );
  return (
    <>
      <div class="scrim" onClick={close} />
      <div
        ref={root}
        class={sheet ? "dialog sheet" : "dialog"}
        data-action={action}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        onKeyDown={keyDown}
      >
        <header>
          <h2>{title}</h2>
          {action === "open" && checkouts && <small>{shown.length === checkouts.length ? `${checkouts.length} checkouts` : `${shown.length}/${checkouts.length} checkouts`}</small>}
        </header>
        {repo === undefined && !error && <p class="muted">…</p>}
        {repo === null && !error && <p class="muted">{where} isn't inside a git repository.</p>}
        {repo && action === "new" && (
          <>
            <p class="muted">
              Creates the worktree in {tilde(`${home}/.herdr/worktrees/${repo.name}/`, home)} and opens it in a new space. An existing branch is checked out; a new branch is split from where you are now.
            </p>
            {field("branch name")}
          </>
        )}
        {repo && action === "open" && checkouts && (
          <>
            {field("filter worktrees")}
            <ul class="checkouts" role="listbox" aria-label="worktree">
              {shown.map((checkout, i) => {
                const there = spaceOf(checkout);
                return (
                  <li key={checkout.path}>
                    <button
                      type="button"
                      role="option"
                      aria-selected={i === at}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => open(checkout)}
                    >
                      <span class="line">
                        <span class="branch">{checkout.branch ?? "detached"}</span>
                        {checkout.main && <small>main checkout</small>}
                        {there ? <small class="open">open</small> : checkout.at > 0 && <small>{ago(checkout.at)}</small>}
                      </span>
                      <small class="path">{tilde(checkout.path, home)}</small>
                    </button>
                  </li>
                );
              })}
              {shown.length === 0 && <li class="muted">No matching worktrees.</li>}
            </ul>
          </>
        )}
        {error && (
          <p class="error" role="alert">
            {error}
          </p>
        )}
        {sheet || touch() ? (
          <div class="actions">
            <button type="button" onClick={close}>
              Cancel
            </button>
            {action === "new" && (
              <button type="button" class="go" disabled={!repo || busy} onClick={() => void create()}>
                {busy ? "Creating…" : "Create"}
              </button>
            )}
          </div>
        ) : (
          <p class="shortcuts">
            {busy ? "Creating…" : action === "new" ? (repo ? "↵ create · esc cancel" : "esc close") : "↑↓ choose · ↵ open · esc close"}
          </p>
        )}
      </div>
    </>
  );
}

/** 足したものと閉じたタブの知らせ。頼んでいる間と、できなかったとき。 */
export function MakerNotice({ workspace }: { workspace: Workspace }) {
  const state = useStore(workspace.maker.state);
  if (state.kind === "idle") return null;
  return (
    <div class="made" role="status">
      {state.kind === "working" ? (
        <p class="notice">{state.what === "close" ? "Closing…" : "Adding…"}</p>
      ) : (
        <p class="notice problem">
          <span>{state.message}</span>
          <button type="button" onClick={() => workspace.maker.dismiss()}>
            Close
          </button>
        </p>
      )}
    </div>
  );
}

function machineOf(workspace: Workspace, name: string) {
  const machine = workspace.machines.find((each) => each.name === name);
  if (!machine) throw new Error(`${name} isn't a configured machine`);
  return machine;
}

/** 始めるフォルダ。打っている端末がその space にあれば、そのフォルダ。なければ、その space の初めの端末のフォルダ。 */
function folderFor(workspace: Workspace, { machine, space }: Target): string | null {
  const { sources, opened } = workspace.state.get();
  const view = opened?.kind === "view" ? opened.view : null;
  const active: Terminal | null = view?.place?.machine === machine && view.place.space.id === space.id ? (view.active?.terminal ?? null) : null;
  // cwd を伝えられない端末もある。空のフォルダは渡さず、次の当てに進む。
  const cwd = active && (active.foreground?.cwd || active.cwd);
  if (cwd) return cwd;
  return placeOf(space, sources.find(({ name }) => name === machine)?.terminals ?? []);
}

/**
 * 新しいタブは端末が 1 つなので、端末の場所の全部を使う。打っている端末の、文字の大きさと、場所に対する大きさから見積もる。
 * 打っている端末がなければ、core の既定の大きさのまま始め、開いたときにこの画面の大きさになる。
 */
function newTerminalSize(workspace: Workspace): Size | undefined {
  const pane = workspace.panes.active;
  const fit = pane?.size;
  if (!pane || !fit) return undefined;
  const slot = document.querySelector(`[data-pane="${pane.id}"]`)?.getBoundingClientRect();
  // 文字を縮めて見せていても、`.screen` は、縮める前の大きさ（`fit`）を測った場所。
  const screen = document.querySelector(`[data-pane="${pane.id}"] .screen`)?.getBoundingClientRect();
  const stage = document.querySelector(".stage .slots")?.getBoundingClientRect();
  if (!slot || !screen || !stage || screen.width === 0 || screen.height === 0) return fit;
  const cols = Math.floor((fit.cols * (stage.width - (slot.width - screen.width))) / screen.width);
  const rows = Math.floor((fit.rows * (stage.height - (slot.height - screen.height))) / screen.height);
  return { cols: Math.max(fit.cols, cols), rows: Math.max(fit.rows, rows) };
}
