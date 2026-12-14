import type { Core, Space, Tab, Terminal } from "../protocol/index.ts";
import { withoutEnded } from "./ended.ts";
import { AGENT_STATUSES, type AgentStatus, agentStatus, terminalsOf, worstStatus } from "./layout.ts";
import type { MachineLayout } from "./layout-watch.ts";
import type { Machine } from "./machine.ts";
import { withLabeledTabs } from "./provisional.ts";

// 全部のマシンを合わせて、画面が知りたいこと。
// core は、足したマシンの端末も `server/t7` の住所で同じ一覧に入れる。そのマシンに Hub からもつないでいると、
// 同じ端末が `t7` としても見える。core の id で見分けて、1 つにまとめる。

/** 端末を開く道。`address` は、`machine` から見た住所。 */
export type Place = { readonly machine: string; readonly address: string };

/** マシン 1 台について、今わかっていること。 */
export type Source = {
  readonly name: string;
  readonly online: boolean;
  readonly terminals: readonly Terminal[];
  /** まだ読めていなければ null。どの端末がタブにあるかわからないので、そのマシンの端末は出さない。 */
  readonly layout: MachineLayout | null;
};

/**
 * `state`・`terminals`・`layout` のどれかが変わったら、作り直す。終わった端末は、アプリと同じくタブから外し、
 * アプリがまだ拾っていない端末は、仮のタブに入れる。
 */
export function sourceOf({ name, state, terminals, layout }: Machine): Source {
  const read = layout.get();
  const list = terminals.get();
  return { name, online: state.get().kind === "online", terminals: list, layout: read && withLabeledTabs(withoutEnded(read, list), list) };
}

/** `machine` から見たタブ。 */
export type TabPlace = { readonly machine: string; readonly space: Space; readonly tab: Tab };

/** `address` は、`machine` から見た、その端末の住所。 */
export type TerminalPlace = TabPlace & { readonly address: string };

export type ListedTerminal = {
  /** どのマシンから見ても、つなぎ直しても変わらない。 */
  readonly key: string;
  readonly terminal: Terminal;
  readonly status: AgentStatus | null;
  /** 開き方。勧める順に並べてあり、ふつうは先頭で開く。`terminal` は先頭で見えているもの。 */
  readonly routes: readonly [Place, ...Place[]];
  /** この端末があるタブ。アプリの並びになければ空。 */
  readonly tabs: readonly TerminalPlace[];
};

/** エージェントが始めた端末。アプリは、始めたエージェントの下に置く。 */
export type Helper = ListedTerminal & { readonly depth: number };

export type Agent = ListedTerminal & {
  readonly status: AgentStatus;
  readonly pinned: boolean;
  /** 上から下へ並べる順。`depth` は 1 から。 */
  readonly helpers: readonly Helper[];
};

/** Herdr アプリがピン留めを書くラベル。中身があれば留めてある。アプリとブラウザで同じピンを見る。 */
export const PIN_LABEL = "herdr.pinned";

export const isPinned = (terminal: Terminal): boolean => Boolean(terminal.labels[PIN_LABEL]);

export type AgentGroup = { readonly kind: "pinned" | AgentStatus; readonly agents: readonly Agent[] };

/** その端末の開き方と、あるタブ。もうない端末と、並びがまだ読めていないマシンの端末は null。 */
export function findTerminal(sources: readonly Source[], place: Place): ListedTerminal | null {
  const key = terminalKey(sources, place);
  return key === null ? null : (survey(sources).get(key) ?? null);
}

/** 全部のマシンの端末。同じ端末は 1 つにまとめてある。並びがまだ読めていないマシンの端末は入らない。 */
export function listedTerminals(sources: readonly Source[]): readonly ListedTerminal[] {
  return [...survey(sources).values()];
}

/** `key` の端末の開き方と、あるタブ。もうなければ null。 */
export function listedTerminal(sources: readonly Source[], key: string): ListedTerminal | null {
  return survey(sources).get(key) ?? null;
}

/** `ListedTerminal.key` と同じもの。もうない端末でも決まる。並びがまだ読めていないマシンの端末は null。 */
export function terminalKey(sources: readonly Source[], { machine, address }: Place): string | null {
  const layout = sources.find(({ name }) => name === machine)?.layout;
  return layout ? identify(address, layout, coresOf(sources)) : null;
}

/** 動いているのに、どのタブにもない端末。`hc run` で始めたものや、エージェントが始めたもの。急いで見るものが先。 */
export function unplacedTerminals(sources: readonly Source[]): readonly ListedTerminal[] {
  const loose = [...survey(sources).values()].filter(({ terminal, tabs }) => terminal.state === "live" && tabs.length === 0);
  const order: readonly (AgentStatus | null)[] = [...AGENT_STATUSES, null];
  return order.flatMap((status) => loose.filter((each) => each.status === status));
}

/**
 * Herdr アプリの Agents の一覧。どれかのタブにあって、状態を伝えている端末が入る。空のまとまりは出さない。
 *
 * アプリの「Priority」の並びに合わせた（herdr-app の defaults/mods/agents/main.js）。ピン留めが先で、次に急ぐ順、
 * 同じなら最近変わった順。エージェントが始めた端末は、その下に置き、そちらのほうが急ぐなら、そのまとまりに入れる。
 */
export function agentGroups(sources: readonly Source[]): readonly AgentGroup[] {
  const entries = [...survey(sources).values()];
  const children = Map.groupBy(
    entries.filter(({ terminal }) => terminal.state === "live"),
    ({ parent }) => parent,
  );
  const helpersOf = (root: string, parent: string, depth: number): Helper[] =>
    (children.get(parent) ?? []).flatMap((child) => {
      if (child.key === root) return [];
      // 画面に場所のない端末が終えたことは、始めたエージェントが見る。
      const status = child.status === "done" && child.tabs.length === 0 ? "idle" : child.status;
      return [{ ...child, status, depth }, ...helpersOf(root, child.key, depth + 1)];
    });

  const agents = entries.flatMap((entry) => {
    if (entry.status === null || entry.tabs.length === 0) return [];
    const helpers = helpersOf(entry.key, entry.key, 1);
    const pinned = isPinned(entry.terminal);
    // 下にあるものが終えても、まだ作業しているエージェントは「作業中」のまま。
    const below = helpers.map(({ status }) => (status === "done" ? "idle" : status));
    return [{ ...entry, status: entry.status, pinned, helpers, urgency: worstStatus([entry.status, ...below]) }];
  });
  const nested = new Set(agents.flatMap(({ helpers }) => helpers.map(({ key }) => key)));
  const rows = agents
    .filter(({ key, pinned }) => pinned || !nested.has(key))
    .sort((a, b) => (b.terminal.statusMs ?? 0) - (a.terminal.statusMs ?? 0));
  const byUrgency = AGENT_STATUSES.map((status) => ({ kind: status, agents: rows.filter(({ urgency }) => urgency === status) }));
  return [
    { kind: "pinned" as const, agents: byUrgency.flatMap((group) => group.agents.filter(({ pinned }) => pinned)) },
    ...byUrgency.map(({ kind, agents }) => ({ kind, agents: agents.filter(({ pinned }) => !pinned) })),
  ].filter((group) => group.agents.length > 0);
}

type Entry = ListedTerminal & { readonly parent: string | null; readonly tabs: TerminalPlace[] };

type ReadSource = Source & { readonly layout: MachineLayout };

const isRead = (source: Source): source is ReadSource => source.layout !== null;

const coresOf = (sources: readonly Source[]): Core[] => sources.filter(isRead).map(({ layout }) => layout.core);

/** 1 度描く間に、同じ `sources` から何度も聞かれる。 */
const surveys = new WeakMap<readonly Source[], ReadonlyMap<string, Entry>>();

function survey(sources: readonly Source[]): ReadonlyMap<string, Entry> {
  const entries = surveys.get(sources) ?? gather(sources);
  surveys.set(sources, entries);
  return entries;
}

/** 全部のマシンの端末を、同じものを 1 つにまとめて、マシンの順、core の順に並べる。 */
function gather(sources: readonly Source[]): ReadonlyMap<string, Entry> {
  const read = sources.filter(isRead);
  const cores = coresOf(sources);
  const seen = read.flatMap((source) => source.terminals.map((terminal) => ({ source, terminal })));
  const entries = new Map<string, Entry>();
  for (const [key, same] of Map.groupBy(seen, ({ source, terminal }) => identify(terminal.address, source.layout, cores))) {
    const [best, ...others] = same.sort(byRoute);
    if (!best) continue;
    const { source, terminal } = best;
    entries.set(key, {
      key,
      terminal,
      status: agentStatus(terminal),
      routes: [routeOf(best), ...others.map(routeOf)],
      tabs: [],
      parent: terminal.parent && identify(terminal.parent, source.layout, cores),
    });
  }
  for (const { name: machine, layout } of read) {
    for (const space of layout.spaces) {
      for (const tab of space.tabs) {
        for (const address of terminalsOf(tab)) {
          entries.get(identify(address, layout, cores))?.tabs.push({ machine, space, tab, address });
        }
      }
    }
  }
  return entries;
}

type Seen = { readonly source: ReadSource; readonly terminal: Terminal };

const routeOf = ({ source, terminal }: Seen): Place => ({ machine: source.name, address: terminal.address });

/** 勧める順。つながっているマシンが先。どちらもつながっているか、どちらも切れていれば、間に core を挟まないほうが先。 */
function byRoute(a: Seen, b: Seen): number {
  const hops = ({ terminal }: Seen) => terminal.address.split("/").length;
  return Number(b.source.online) - Number(a.source.online) || hops(a) - hops(b);
}

/** `address` は、`layout` のマシンから見た住所。どのマシンから見ても同じものに変える。 */
function identify(address: string, { core, machines }: MachineLayout, cores: readonly Core[]): string {
  const slash = address.indexOf("/");
  if (slash < 0) return `${core.id}/${address}`;
  const prefix = address.slice(0, slash);
  const added = machines.find(({ name }) => name === prefix)?.core;
  const id = added?.id ?? onlyCoreCalled(prefix, [core, ...machines.map((machine) => machine.core), ...cores]);
  return id === null ? `${core.id}/${address}` : `${id}/${address.slice(slash + 1)}`;
}

/** 親の住所には、呼び名の代わりに、core の id やホスト名が付いていることがある。ホスト名が重なっていれば、決めない。 */
function onlyCoreCalled(prefix: string, cores: readonly Core[]): string | null {
  const ids = [...new Set(cores.filter(({ id, name }) => id === prefix || name === prefix).map(({ id }) => id))];
  return ids.length === 1 ? (ids[0] ?? null) : null;
}
