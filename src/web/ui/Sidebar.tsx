import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";
import type { Space } from "../../protocol/index.ts";
import { spaceName, worstStatus } from "../layout.ts";
import type { Machine } from "../machine.ts";
import { type Agent, type AgentGroup, agentGroups, type Helper, type ListedTerminal, type Source, unplacedTerminals } from "../overview.ts";
import { useStore } from "../store.ts";
import { folderOf, nameOf, shortNameOf } from "../terminals.ts";
import type { View } from "../view.ts";
import type { Workspace } from "../workspace.ts";
import { keepFocus } from "./focus.ts";
import type { Go } from "./go.ts";
import { ProgramIcon, STATUS_LABEL, StatusMark } from "./Mark.tsx";
import { MACHINE_LABEL, MachineNotice } from "./messages.tsx";
import { Reload } from "./Reload.tsx";

type SidebarProps = {
  readonly workspace: Workspace;
  readonly go: Go;
  /** 一覧の上に出す知らせ。 */
  readonly notice: ComponentChildren;
  /** 一覧の終わりに出すもの。 */
  readonly children?: ComponentChildren;
};

/** Herdr アプリの側面と同じに、上が space、下がエージェント。狭い画面では、2 つを段で替える。 */
export function Sidebar({ workspace, go, notice, children }: SidebarProps) {
  const { sources, opened } = useStore(workspace.state);
  const wide = useStore(workspace.wide);
  const [picked, pick] = useState<"spaces" | "agents">("spaces");
  const view = opened?.kind === "view" ? opened.view : null;
  const groups = agentGroups(sources);
  const hasLayout = sources.some(({ layout }) => (layout?.spaces.length ?? 0) > 0);

  const spaces = hasLayout && <Spaces sources={sources} view={view} workspace={workspace} go={go} />;
  const agents = hasLayout && (
    <Agents groups={groups} sources={sources} selected={view?.active?.key ?? null} open={(agent) => go(() => workspace.openTerminal(agent))} />
  );
  const rest = (
    <>
      <Machines machines={workspace.machines} sources={sources} selected={view?.active?.key ?? null} open={(terminal) => go(() => workspace.openTerminal(terminal))} />
      <Reload />
      {children}
    </>
  );
  const segment = (value: typeof picked, label: string, mark?: ComponentChildren) => (
    <button type="button" class="tab" aria-current={picked === value} onClick={() => pick(value)}>
      {label}
      {mark}
    </button>
  );
  return (
    <nav class="list" aria-label="端末の一覧">
      <header class="bar">
        <span class="avatar" aria-hidden="true">
          &gt;_
        </span>
        <h1>Herdr</h1>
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

type SpacesProps = { readonly sources: readonly Source[]; readonly view: View | null; readonly workspace: Workspace; readonly go: Go };

function Spaces({ sources, view, workspace, go }: SpacesProps) {
  return (
    <section aria-label="Spaces">
      <h2 class="caption">Spaces</h2>
      <ul>
        {sources.flatMap(({ name: machine, online, terminals, layout }) =>
          (layout?.spaces ?? []).map((space) => {
            const name = spaceName(space, terminals);
            const isCurrent = view?.place?.machine === machine && view.place.space.id === space.id;
            return (
              <li key={`${machine}/${space.id}`}>
                <button
                  type="button"
                  class="row"
                  data-space={space.id}
                  data-online={online}
                  aria-current={isCurrent}
                  disabled={space.tabs.length === 0}
                  onMouseDown={keepFocus}
                  onClick={() => go(() => workspace.openSpace(machine, space))}
                >
                  <span class="avatar" aria-hidden="true">
                    {initialOf(name)}
                  </span>
                  <span class="name">{name}</span>
                  <small>{placeOf(space, name, machine, sources.length > 1)}</small>
                </button>
              </li>
            );
          }),
        )}
      </ul>
    </section>
  );
}

/** 名前の頭の、並べるための記号（├── など）は飛ばす。 */
const initialOf = (name: string) => (name.match(/[\p{L}\p{N}]/u)?.[0] ?? name.slice(0, 1)).toUpperCase();

/** 名前の右に出すもの。マシンがいくつもあれば、マシンの名前。1 つなら、名前と違うときだけ、フォルダ。 */
function placeOf(space: Space, name: string, machine: string, isOneOfMany: boolean): string {
  if (isOneOfMany) return machine;
  const folder = space.folder.match(/[^/]+(?=\/*$)/)?.[0] ?? "";
  return name.includes(folder) ? "" : folder;
}

type AgentsProps = {
  readonly groups: readonly AgentGroup[];
  readonly sources: readonly Source[];
  readonly selected: string | null;
  readonly open: (terminal: ListedTerminal) => void;
};

function Agents({ groups, sources, selected, open }: AgentsProps) {
  return (
    <section class="agents" aria-label="Agents">
      <h2 class="caption">Agents</h2>
      {groups.length === 0 && <p class="notice">タブにエージェントはいません。</p>}
      {groups.map(({ kind, agents }) => (
        <section key={kind} aria-label={kind === "pinned" ? "ピン留め" : STATUS_LABEL[kind]}>
          <h3 class={`caption ${kind}`}>
            <b>{kind === "pinned" ? "ピン留め" : STATUS_LABEL[kind]}</b> {agents.length}
          </h3>
          <ul>
            {agents.map((agent) => (
              <li key={agent.key}>
                <AgentRow agent={agent} sources={sources} selected={selected} open={open} />
              </li>
            ))}
          </ul>
        </section>
      ))}
    </section>
  );
}

function AgentRow({ agent, sources, selected, open }: Omit<AgentsProps, "groups"> & { readonly agent: Agent }) {
  const [place] = agent.tabs;
  const source = sources.find(({ name }) => name === place?.machine);
  // タブのないものは、マシンごとのまとまりに出す。
  const helpers = agent.helpers.filter(({ tabs }) => tabs.length > 0);
  const row = (terminal: Agent | Helper, name: string, detail: string, depth: number) => (
    <button
      type="button"
      class="row"
      style={{ "--depth": depth }}
      data-address={terminal.routes[0].address}
      data-online={sources.find(({ name }) => name === terminal.routes[0].machine)?.online}
      aria-current={terminal.key === selected}
      onMouseDown={keepFocus}
      onClick={() => open(terminal)}
    >
      <ProgramIcon isAgent={terminal.status !== null} />
      <span class="name">{name}</span>
      <small>{detail}</small>
      <StatusMark status={terminal.status} idle />
    </button>
  );
  return (
    <>
      {/* タブに名前がなければ、アプリと同じに、そのエージェントの題を出す。 */}
      {place && source && row(agent, spaceName(place.space, source.terminals), place.tab.name || shortNameOf(agent.terminal), 0)}
      {helpers.map((helper) => (
        <div key={helper.key}>{row(helper, nameOf(helper.terminal), "", helper.depth)}</div>
      ))}
    </>
  );
}

type MachinesProps = {
  readonly machines: readonly Machine[];
  readonly sources: readonly Source[];
  readonly selected: string | null;
  readonly open: (terminal: ListedTerminal) => void;
};

/** マシンごとの、つながっているかどうかと、どのタブにもない端末。 */
function Machines({ machines, sources, selected, open }: MachinesProps) {
  const unplaced = Map.groupBy(unplacedTerminals(sources), ({ routes }) => routes[0].machine);
  return (
    <>
      {machines.map((machine) => (
        <MachineGroup key={machine.name} machine={machine} terminals={unplaced.get(machine.name) ?? []} selected={selected} open={open} />
      ))}
    </>
  );
}

type GroupProps = {
  readonly machine: Machine;
  readonly terminals: readonly ListedTerminal[];
  readonly selected: string | null;
  readonly open: (terminal: ListedTerminal) => void;
};

function MachineGroup({ machine, terminals, selected, open }: GroupProps) {
  const { kind } = useStore(machine.state);
  const isEmpty = kind === "online" && machine.layout.get() !== null && !machine.terminals.get().some(({ state }) => state === "live");
  return (
    <details class="machine" open data-machine={machine.name} data-state={kind}>
      <summary>
        <span class="name">{machine.name}</span>
        <span>{MACHINE_LABEL[kind]}</span>
      </summary>
      <MachineNotice machine={machine} />
      {isEmpty && <p class="notice">動いている端末はありません。</p>}
      {terminals.length > 0 && (
        <ul aria-label="どのタブにもない端末">
          {terminals.map((listed) => (
            <li key={listed.key}>
              <button
                type="button"
                class="row"
                data-address={listed.routes[0].address}
                aria-current={listed.key === selected}
                onMouseDown={keepFocus}
                onClick={() => open(listed)}
              >
                <ProgramIcon isAgent={listed.status !== null} />
                <span class="name">{nameOf(listed.terminal)}</span>
                <small>{folderOf(listed.terminal)}</small>
                <StatusMark status={listed.status} idle />
              </button>
            </li>
          ))}
        </ul>
      )}
    </details>
  );
}
