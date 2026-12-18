import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import type { Space } from "../../protocol/index.ts";
import { spaceName, spaceStatus, worstStatus } from "../layout.ts";
import type { Machine } from "../machine.ts";
import { duration } from "../duration.ts";
import {
  type Agent,
  type AgentGroup,
  agentGroups,
  type Helper,
  isPinned,
  type ListedTerminal,
  PIN_LABEL,
  type Source,
  unplacedTerminals,
} from "../overview.ts";
import { FOLDED_GROUPS, FOLDED_MACHINES, groupSpaces, readFolded, storeFolded } from "../space-groups.ts";
import { spaceRepos } from "../space-repos.ts";
import { useStore } from "../store.ts";
import { APP_VERSION } from "../version.ts";
import { folderOf, nameOf, shortNameOf } from "../terminals.ts";
import type { View } from "../view.ts";
import type { Workspace } from "../workspace.ts";
import { keepFocus } from "./focus.ts";
import type { Go } from "./go.ts";
import { Icon } from "./Icon.tsx";
import { ProgramIcon, STATUS_LABEL, StatusMark } from "./Mark.tsx";
import { MACHINE_LABEL, MachineNotice } from "./messages.tsx";
import { Reload } from "./Reload.tsx";

type SidebarProps = {
  readonly workspace: Workspace;
  readonly go: Go;
  /** 一覧の上に出す知らせ。 */
  readonly notice: ComponentChildren;
  /** 見出しの、題のすぐ右に置く設定のボタン。 */
  readonly settings: ComponentChildren;
  /** 見出しの右端に置く「+」。 */
  readonly plus?: ComponentChildren;
  /** そのマシンに新しい space を作る。上の一覧のマシンの見出しの「+」が使う。 */
  readonly newSpace: (machine: string) => void;
};

/** Herdr アプリの側面と同じに、上が space、下がエージェント。狭い画面では、2 つを段で替える。 */
export function Sidebar({ workspace, go, notice, settings, plus, newSpace }: SidebarProps) {
  const { sources, opened } = useStore(workspace.state);
  const wide = useStore(workspace.wide);
  const [picked, pick] = useState<"spaces" | "agents">("spaces");
  const view = opened?.kind === "view" ? opened.view : null;
  const groups = agentGroups(sources);
  const unplaced = Map.groupBy(unplacedTerminals(sources), ({ routes }) => routes[0].machine);
  const hasLayout = sources.some(({ layout }) => (layout?.spaces.length ?? 0) > 0);
  const choice: Choice = { selected: view?.active?.key ?? null, open: (terminal) => go(() => workspace.openTerminal(terminal)) };

  const spaces = hasLayout && (
    <Spaces
      sources={sources}
      machines={workspace.machines}
      view={view}
      open={(machine, space) => go(() => workspace.openSpace(machine, space))}
      newSpace={newSpace}
    />
  );
  // 留めたかどうかは、core がラベルの変わりを知らせてから一覧に出る。書けなければ、一覧はそのまま。
  const pin = ({ routes: [{ machine, address }] }: ListedTerminal, pinned: boolean) => {
    workspace.machines
      .find(({ name }) => name === machine)
      ?.label(address, { [PIN_LABEL]: pinned ? "1" : "" })
      .catch(() => {});
  };
  const agents = hasLayout && <Agents groups={groups} sources={sources} pin={pin} {...choice} />;
  const rest = (
    <>
      {workspace.machines.map((machine) => (
        <MachineGroup key={machine.name} machine={machine} terminals={unplaced.get(machine.name) ?? []} {...choice} />
      ))}
      <Reload />
      <small class="version">v{APP_VERSION}</small>
    </>
  );
  const segment = (value: typeof picked, label: string, mark?: ComponentChildren) => (
    <button type="button" class="tab" aria-current={picked === value} onClick={() => pick(value)}>
      {label}
      {mark}
    </button>
  );
  return (
    <nav class="list" aria-label="Terminals">
      <header class="bar">
        <span class="avatar" aria-hidden="true">
          &gt;_
        </span>
        <h1>Herdr</h1>
        {settings}
        {plus}
      </header>
      {!wide && hasLayout && (
        <div class="tabs segments">
          {segment("spaces", "Spaces")}
          {segment("agents", "Agents", <StatusMark status={worstStatus(groups.flatMap(({ agents }) => agents.map(({ status }) => status)))} />)}
        </div>
      )}
      {notice}
      {wide ? (
        <>
          {spaces && <div class="scroll upper">{spaces}</div>}
          <div class="scroll">
            {agents}
            {rest}
          </div>
        </>
      ) : (
        <div class="scroll" key={picked}>
          {hasLayout && picked === "agents" ? agents : [spaces, rest]}
        </div>
      )}
    </nav>
  );
}

type SpacesProps = {
  readonly sources: readonly Source[];
  /** worktree かどうかを、space のマシンの git に聞く。2 台以上なら、マシンごとの見出しに、つながっているかを出す。 */
  readonly machines: readonly Machine[];
  readonly view: View | null;
  readonly open: (machine: string, space: Space) => void;
  readonly newSpace: (machine: string) => void;
};

/** 閉じているものと、開け閉め。ブラウザごとに覚える。 */
function useFolded(stored: string): readonly [ReadonlySet<string>, (key: string) => void] {
  const [folded, setFolded] = useState(() => readFolded(stored));
  const toggle = (key: string) => {
    const next = new Set(folded);
    if (!next.delete(key)) next.add(key);
    storeFolded(stored, next);
    setFolded(next);
  };
  return [folded, toggle];
}

function Spaces({ sources, machines, view, open, newSpace }: SpacesProps) {
  useStore(spaceRepos.changes);
  const [folded, toggle] = useFolded(FOLDED_GROUPS);
  const [foldedMachines, toggleMachine] = useFolded(FOLDED_MACHINES);
  const entries = sources.flatMap(({ name: machine, online, terminals, layout }) =>
    (layout?.spaces ?? []).map((space) => {
      const name = spaceName(space, terminals);
      return {
        key: `${machine}/${space.id}`,
        machine,
        name,
        active: view?.place?.machine === machine && view.place.space.id === space.id,
        space,
        online,
        detail: folderBeside(name, space),
        status: spaceStatus(space, terminals),
        repo: spaceRepos.get(machine, space.folder),
      };
    }),
  );
  const folders = entries.filter(({ online }) => online).map(({ machine, space }) => `${machine}\0${space.folder}`);
  useEffect(() => {
    for (const key of new Set(folders)) {
      const [name = "", folder = ""] = key.split("\0");
      const machine = machines.find((one) => one.name === name);
      if (machine && folder) spaceRepos.look(name, folder, (argv, options) => machine.exec(argv, options));
    }
  }, [folders.join("\n")]);
  const list = (rows: typeof entries) => (
    <ul>
      {groupSpaces(rows, folded).map(({ key, machine, name, active, space, online, detail, status, depth, worktree, group }) => (
        <li key={key} class={group ? "group" : undefined}>
          <button
            type="button"
            class="row"
            style={depth > 0 ? { "--depth": depth } : undefined}
            data-worktree={worktree || undefined}
            data-space={space.id}
            data-online={online}
            data-provisional={space.provisional || undefined}
            title={space.provisional ? `${name} (not in the app yet)` : undefined}
            aria-current={active}
            disabled={space.tabs.length === 0}
            onMouseDown={keepFocus}
            onClick={() => open(machine, space)}
          >
            <span class={worktree ? "avatar worktree" : group ? "avatar folder" : "avatar"} aria-hidden="true">
              {worktree ? <Icon name="branch" /> : initialOf(name)}
            </span>
            <span class="name">{name}</span>
            {group?.folded && <span class="count">({group.count})</span>}
            <small>{detail}</small>
            <StatusMark status={status} idle />
          </button>
          {group && (
            <button
              type="button"
              class="fold"
              aria-expanded={!group.folded}
              aria-label={`${name} group`}
              title={group.folded ? `Expand ${name}` : `Collapse ${name}`}
              onMouseDown={keepFocus}
              onClick={() => toggle(key)}
            >
              <Icon name={group.folded ? "right" : "down"} />
            </button>
          )}
        </li>
      ))}
    </ul>
  );
  // マシンが 2 台以上なら、Herdr アプリと同じに、どのマシンにも見出しを出し、その下に分ける。
  const byMachine = Map.groupBy(entries, ({ machine }) => machine);
  return (
    <section aria-label="Spaces">
      <h2 class="caption">Spaces</h2>
      {machines.length > 1
        ? machines.map((machine) => {
            const rows = byMachine.get(machine.name);
            return (
              <MachineSpaces
                key={machine.name}
                machine={machine}
                loaded={sources.some(({ name, layout }) => name === machine.name && layout !== null)}
                folded={foldedMachines.has(machine.name)}
                toggle={() => toggleMachine(machine.name)}
                newSpace={() => newSpace(machine.name)}
              >
                {rows && list(rows)}
              </MachineSpaces>
            );
          })
        : list(entries)}
    </section>
  );
}

type MachineSpacesProps = {
  readonly machine: Machine;
  /** 並びを読めたか。読めて space がなければ、作る行を出す。 */
  readonly loaded: boolean;
  readonly folded: boolean;
  readonly toggle: () => void;
  readonly newSpace: () => void;
  /** そのマシンの space の行。space がなければ、ない。 */
  readonly children?: ComponentChildren;
};

/**
 * Herdr アプリ（mod `spaces-qt`）のマシンの見出しと同じ行。絵、名前、つながっていなければその様子の字、「+」、つながりの点、
 * 開け閉めの矢印。行のどこを押しても開け閉めする。キーボードと読み上げでは、名前のボタンで開け閉めする。
 */
function MachineSpaces({ machine, loaded, folded, toggle, newSpace, children }: MachineSpacesProps) {
  const { kind } = useStore(machine.state);
  const online = kind === "online";
  const state = MACHINE_LABEL[kind];
  const add = `New space on ${machine.name}`;
  return (
    <section class="machine-spaces" aria-label={machine.name} data-state={kind}>
      {/* 名前のボタンの click も、ここに届いて開け閉めする。「+」は届かないように止める。 */}
      <div class="machine-head" onMouseDown={keepFocus} onClick={toggle}>
        <h3>
          <button type="button" aria-expanded={!folded}>
            <Icon name="server" />
            <span class="name">{machine.name}</span>
          </button>
        </h3>
        {/* 様子は、点が読み上げる。字は目で見る人のためなので、2 度は読ませない。 */}
        {!online && (
          <span class="machine-state" aria-hidden="true">
            {state}
          </span>
        )}
        {online && (
          <button
            type="button"
            class="add"
            aria-label={add}
            title={add}
            onClick={(event) => {
              event.stopPropagation();
              newSpace();
            }}
          >
            <Icon name="plus" />
          </button>
        )}
        <i class="dot" role="img" aria-label={state} title={state} />
        <span class="chevron">
          <Icon name={folded ? "right" : "down"} />
        </span>
      </div>
      {!folded &&
        (children ??
          (online && loaded && (
            <button type="button" class="row new-space" onMouseDown={keepFocus} onClick={newSpace}>
              <span class="avatar" aria-hidden="true">
                <Icon name="plus" />
              </span>
              <span class="name">New space there</span>
            </button>
          )))}
    </section>
  );
}

/** 名前の頭の、並べるための記号（├── など）は飛ばす。文字がなければ、初めの絵文字を、つないだものや旗も 1 つのまま出す。 */
export function initialOf(name: string): string {
  const [first] = new Intl.Segmenter().segment(name);
  return (name.match(/[\p{L}\p{N}]/u)?.[0] ?? first?.segment ?? "").toUpperCase();
}

/** space のフォルダの名前。space の名前からわかるなら空。 */
function folderBeside(name: string, { folder }: Space): string {
  const last = folder.match(/[^/]+(?=\/*$)/)?.[0] ?? "";
  return name.includes(last) ? "" : last;
}

/** 一覧から端末を 1 つ選ぶ。 */
type Choice = { readonly selected: string | null; readonly open: (terminal: ListedTerminal) => void };

type RowProps = Choice & {
  readonly listed: ListedTerminal;
  readonly name: string;
  readonly detail: string;
  readonly isOnline: boolean;
  /** 右へずらす段の数。 */
  readonly depth?: number;
  /** 状態の印の左に置くもの。 */
  readonly aside?: ComponentChildren;
};

function Row({ listed, name, detail, isOnline, depth = 0, aside, selected, open }: RowProps) {
  return (
    <button
      type="button"
      class="row"
      style={{ "--depth": depth }}
      data-address={listed.routes[0].address}
      data-online={isOnline}
      aria-current={listed.key === selected}
      onMouseDown={keepFocus}
      onClick={() => open(listed)}
    >
      <ProgramIcon terminal={listed.terminal} />
      <span class="name">{name}</span>
      <small>{detail}</small>
      {aside}
      <StatusMark status={listed.status} idle />
    </button>
  );
}

type AgentsProps = Choice & {
  readonly groups: readonly AgentGroup[];
  readonly sources: readonly Source[];
  /** 端末を一覧の上に留める、または外す。 */
  readonly pin: (terminal: ListedTerminal, pinned: boolean) => void;
};

/** 経過時間を書き直す間隔。分より細かくは出さない。 */
const CLOCK_MS = 30_000;

function useNow(): number {
  const [now, tick] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => tick(Date.now()), CLOCK_MS);
    return () => clearInterval(timer);
  }, []);
  return now;
}

function Agents({ groups, sources, pin, ...choice }: AgentsProps) {
  const now = useNow();
  const sourceOf = (machine: string | undefined) => sources.find(({ name }) => name === machine);
  const row = (listed: Agent | Helper, name: string, detail: string, depth: number) => {
    // Herdr アプリと同じく、時間とピンは上のエージェントの行だけに出す。下の行は、留めても上へ移らない。
    const top = depth === 0;
    const pinned = isPinned(listed.terminal);
    const { statusMs } = listed.terminal;
    const action = pinned ? "Unpin" : "Pin to the top";
    // Herdr アプリと同じく、状態が変わってからの時間。人が見て「完了」が「待機」になっても、数え直さない。
    const since = (
      <span class="since" title={statusMs === null ? undefined : new Date(statusMs).toLocaleString()}>
        {statusMs === null ? "" : duration(now - statusMs)}
      </span>
    );
    return (
      <li key={listed.key} class="agent">
        <Row
          {...choice}
          listed={listed}
          name={name}
          detail={detail}
          depth={depth}
          aside={top && since}
          isOnline={sourceOf(listed.routes[0].machine)?.online ?? false}
        />
        {top && (
          <button type="button" class="pin" aria-label={action} title={action} onMouseDown={keepFocus} onClick={() => pin(listed, !pinned)}>
            <Icon name={pinned ? "unpin" : "pin"} />
          </button>
        )}
      </li>
    );
  };
  const rowsOf = (agent: Agent) => {
    const [place] = agent.tabs;
    const space = place ? spaceName(place.space, sourceOf(place.machine)?.terminals ?? []) : "";
    // どのタブにもないものは、マシンごとのまとまりに出す。
    const helpers = agent.helpers.filter(({ tabs }) => tabs.length > 0);
    return [
      // タブに名前がなければ、アプリと同じに、そのエージェントの題を出す。
      row(agent, space, place?.tab.name || shortNameOf(agent.terminal), 0),
      ...helpers.map((helper) => row(helper, nameOf(helper.terminal), "", helper.depth)),
    ];
  };
  return (
    <section class="agents" aria-label="Agents">
      <h2 class="caption">Agents</h2>
      {groups.length === 0 && <p class="notice">No agents in tabs.</p>}
      {groups.map(({ kind, agents }) => {
        const label = kind === "pinned" ? "Pinned" : STATUS_LABEL[kind];
        return (
          <section key={kind} aria-label={label}>
            <h3 class={`caption ${kind}`}>
              <b>{label}</b> {agents.length}
            </h3>
            <ul>{agents.flatMap(rowsOf)}</ul>
          </section>
        );
      })}
    </section>
  );
}

type MachineProps = Choice & {
  readonly machine: Machine;
  /** どのタブにもない端末。 */
  readonly terminals: readonly ListedTerminal[];
};

/** マシンとつながっているかどうかと、どのタブにもない端末。 */
function MachineGroup({ machine, terminals, ...choice }: MachineProps) {
  const { kind } = useStore(machine.state);
  const isEmpty = kind === "online" && machine.layout.get() !== null && !machine.terminals.get().some(({ state }) => state === "live");
  return (
    <details class="machine" open data-machine={machine.name} data-state={kind}>
      <summary>
        <span class="name">{machine.name}</span>
        <span>{MACHINE_LABEL[kind]}</span>
      </summary>
      <MachineNotice machine={machine} />
      {isEmpty && <p class="notice">No running terminals.</p>}
      {terminals.length > 0 && (
        <ul aria-label="Terminals not in any tab">
          {terminals.map((listed) => (
            <li key={listed.key}>
              <Row {...choice} listed={listed} name={nameOf(listed.terminal)} detail={folderOf(listed.terminal)} isOnline={kind === "online"} />
            </li>
          ))}
        </ul>
      )}
    </details>
  );
}
