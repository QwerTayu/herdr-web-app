import { DisconnectedError, HcConnection, LAYOUT_DOCUMENT, readLayout, type Terminal, type TransportReceiver } from "../protocol/index.ts";
import { agentStatus, spaceName, terminalPlaces } from "../protocol/places.ts";
import { SPACE_LABEL, TAB_LABEL, withLabeledTabs } from "../protocol/provisional.ts";
import { type Dial, ENDINGS } from "./pipe.ts";
import type { Kind, Subscriber } from "./push.ts";

// 同じ端末が、動くマシンからは `t7`、ほかのマシンからは `server/t7` に見える。どこから見ても 1 つの端末として扱うため、
// 状態は、端末が動く core ごとに 1 つだけ覚える。どのマシンの space にあるかは、それとは別に、マシンごとに覚える。

type Stamp = { status: ReturnType<typeof agentStatus>; turn: number; statusMs: number | null };
/** core 1 つの端末を、最後に見たときの状態。キーは、その core での住所。`at` は、その見回りを始めた時刻。 */
type Seen = { at: number; stamps: Map<string, Stamp> };
/** マシン 1 台の space に、最後に見たとき置いてあった端末。 */
type Desk = {
  core: string;
  /** キーは `<端末が動く core の id>/<その core での住所>`。`address` は、このマシンから見た住所。 */
  places: Map<string, { address: string; title: string }>;
  /** 今ある端末のラベルが指すタブのうち、並びに入ったことのあるもの（`<space の id>/<タブの id>`）。 */
  placed: Set<string>;
};
/** 前の見回りまでに見たもの。`seen` のキーは core の id、`desks` のキーはマシンの名前。 */
export type Memory = { seen: Map<string, Seen>; desks: Map<string, Desk> };

/** `baseline` は、比べた前の見回りの `at`。 */
type Notice = { kind: Kind; message: string; baseline: number };

/** その種類をオンにしたあとの見回りと比べて、変わったものだけを知らせる。オンにする前から待っている端末では鳴らさない。 */
export const wants = (to: Subscriber, kind: Kind, baseline: number): boolean => to[kind] && to.since[kind] <= baseline;

/** 前に見たときから、入力待ちか完了になったなら、その種類。 */
function changeOf(old: Stamp | undefined, { status, turn, statusMs }: Stamp): Kind | null {
  if (status !== "blocked" && status !== "done") return null;
  // 終えた回を伝えたあとに、プログラムの言葉が done から idle に変わることがある。同じ回の完了は 1 度だけ知らせる。
  // 入力待ちは、同じ回の中で何度も起きるので、時刻も比べる。
  const again = status === "blocked" && old?.statusMs !== statusMs;
  return old?.status !== status || old.turn !== turn || again ? status : null;
}

type Reader = Pick<HcConnection, "hello" | "listTerminals" | "listMachines"> & {
  getDocument(name: typeof LAYOUT_DOCUMENT): ReturnType<HcConnection["getDocument"]>;
};

/** マシン 1 台を見たもの。 */
export type Sight = Awaited<ReturnType<typeof look>>;

/** マシン 1 台の端末の一覧・足したマシンの一覧・space の並びを読む。 */
export async function look(connection: Reader, machine: string) {
  const terminals = await connection.listTerminals();
  const added = await connection.listMachines();
  const { value } = await connection.getDocument(LAYOUT_DOCUMENT);
  return { machine, core: connection.hello.core.id, terminals, added, spaces: readLayout(value) };
}

/** `<足したマシンの名前>/<そこでの住所>` を分ける。自分の端末なら `name` は null。 */
function split(address: string): { name: string | null; local: string } {
  const slash = address.indexOf("/");
  return slash < 0 ? { name: null, local: address } : { name: address.slice(0, slash), local: address.slice(slash + 1) };
}

function deskOf({ core, terminals, added, spaces }: Sight, before: Desk | undefined): Desk {
  const labelled = new Set(terminals.map(({ labels }) => `${labels[SPACE_LABEL]}/${labels[TAB_LABEL]}`));
  const tabs = spaces.flatMap((space) => space.tabs.map((tab) => `${space.id}/${tab.id}`));
  const placed = new Set([...(before?.core === core ? before.placed : []), ...tabs].filter((tab) => labelled.has(tab)));
  const places: Desk["places"] = new Map();
  // アプリがまだ拾っていない端末も、画面と同じに、ラベルの space とタブにあるとみなす。
  for (const { space, address } of terminalPlaces(withLabeledTabs({ spaces, placed }, terminals).spaces)) {
    const { name, local } = split(address);
    const owner = name === null ? core : added.find((machine) => machine.name === name)?.core.id;
    if (owner) places.set(`${owner}/${local}`, { address, title: spaceName(space, terminals).slice(0, 200) });
  }
  return { core, places, placed };
}

/** ある core の端末を、あるマシンから見たもの。`address` は、そのマシンから見た住所。 */
type View = { core: string; machine: string; terminals: { local: string; address: string; terminal: Terminal }[] };

/**
 * 見えている core ごとに 1 つ。その core のマシンに届いていればそこから、いなければ、ほかのマシンから見たものを使う。
 * つながっていないマシンの端末は一覧に出ないので、そのときは入れず、前に見た状態を残す。
 */
function viewsOf(sights: readonly Sight[]): View[] {
  const own: View[] = [];
  const others: View[] = [];
  for (const { machine, core, terminals, added } of sights) {
    const seen = Map.groupBy(
      terminals.map((terminal) => ({ ...split(terminal.address), address: terminal.address, terminal })),
      ({ name }) => name,
    );
    own.push({ core, machine, terminals: seen.get(null) ?? [] });
    for (const { name, core } of added) {
      const terminals = seen.get(name);
      if (terminals) others.push({ core: core.id, machine, terminals });
    }
  }
  const views = new Map<string, View>();
  for (const view of [...own, ...others]) if (!views.has(view.core)) views.set(view.core, view);
  return [...views.values()];
}

function bodyOf(kind: Kind, { status }: Terminal): string {
  if (kind === "done") return "Finished";
  return status?.state === "error" ? "Stopped with an error" : "Waiting for input";
}

/**
 * 今見たものを、覚えているものと比べる。届かなかったマシンの space は、最後に見たときのままとみなす。Mac を閉じている間も、
 * Mac の space に置いたサーバーの端末を知らせるため。どの space にもない端末は、エージェントが裏で動かしていることが多いので
 * 知らせない。`configured` にないマシンのことは忘れる。
 */
export function compare(
  memory: Memory | undefined,
  sights: readonly Sight[],
  at: number,
  configured: { has(machine: string): boolean },
): { memory: Memory; notices: Notice[] } {
  const unseen = [...(memory?.desks ?? [])].filter(([name]) => configured.has(name) && !sights.some(({ machine }) => machine === name));
  // 届いたマシンを先にする。知らせには、初めに見つかった space の名前を使う。
  const desks = new Map([...sights.map((sight) => [sight.machine, deskOf(sight, memory?.desks.get(sight.machine))] as const), ...unseen]);
  const listed = new Map(sights.map(({ machine, terminals }) => [machine, new Set(terminals.map(({ address }) => address))]));
  const seen = new Map(memory?.seen);
  const notices: Notice[] = [];
  for (const { core, machine, terminals } of viewsOf(sights)) {
    const before = memory?.seen.get(core);
    const stamps = new Map<string, Stamp>();
    seen.set(core, { at, stamps });
    for (const { local, address, terminal } of terminals) {
      const stamp = { status: agentStatus(terminal), turn: terminal.turn, statusMs: terminal.statusMs };
      stamps.set(local, stamp);
      // 初めて見た core は、覚えるだけにする。
      const kind = before && changeOf(before.stamps.get(local), stamp);
      if (!kind) continue;
      const holders = [...desks].flatMap(([machine, { places }]) => {
        const place = places.get(`${core}/${local}`);
        return place ? [{ machine, ...place }] : [];
      });
      const [first] = holders;
      if (!first) continue;
      // 押したときに開けるように、置いたマシンから今見えていればその住所、見えていなければ、見えているマシンの住所にする。
      const at = holders.find((holder) => listed.get(holder.machine)?.has(holder.address)) ?? { machine, address, title: first.title };
      // sw.js が読む形。端末の中身は入れない。
      const message = JSON.stringify({ machine: at.machine, address: at.address, title: at.title, body: bodyOf(kind, terminal) });
      notices.push({ kind, baseline: before.at, message });
    }
  }
  return { memory: { seen, desks }, notices };
}

const NO_ANSWER = "No answer within 25 seconds";

/** マシンにつないで `read` を 1 度呼び、切る。つなげないか、25 秒で終わらなければ、わけを持って reject する。 */
export async function withConnection<T>(prepare: () => Promise<Dial>, read: (connection: Reader) => Promise<T>): Promise<T> {
  let close: (() => void) | undefined;
  let receiver: TransportReceiver | undefined;
  let finished = false;
  const end = () => {
    if (finished) return;
    finished = true;
    close?.();
  };
  const run = async () => {
    const dial = await prepare();
    if (finished) throw new DisconnectedError(NO_ANSWER);
    const ready = Promise.withResolvers<Reader>();
    close = dial({
      opened(write) {
        if (finished) return;
        ready.resolve(
          HcConnection.open({
            send: (bytes) => write(bytes, () => {}),
            close: end,
            listen: (listener) => {
              receiver = listener;
            },
          }),
        );
      },
      data: (bytes) => receiver?.receive(bytes),
      ended(reason) {
        const why = ENDINGS[reason].reason;
        if (receiver) receiver.closed(why);
        else ready.reject(new DisconnectedError(why));
      },
    });
    return read(await ready.promise);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DisconnectedError(NO_ANSWER)), 25_000);
  });
  try {
    return await Promise.race([run(), timeout]);
  } finally {
    clearTimeout(timer);
    end();
  }
}
