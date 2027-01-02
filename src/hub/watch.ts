import { type AddedMachine, DisconnectedError, HcConnection, LAYOUT_DOCUMENT, readLayout, type Terminal, type TransportReceiver } from "../protocol/index.ts";
import { agentStatus, spaceName, terminalPlaces } from "../protocol/places.ts";
import { withLabeledTabs } from "../protocol/provisional.ts";
import { type Dial, ENDINGS } from "./pipe.ts";
import type { Kind, Subscriber } from "./push.ts";

type Stamp = { status: ReturnType<typeof agentStatus>; turn: number; statusMs: number | null };
/** 前の見回りで見たもの。`at` は、その見回りを始めた時刻。 */
export type Snapshot = { at: number; core: string; stamps: Map<string, Stamp>; guests: Map<string, Guest> };

/**
 * そのマシンの space に置いてある、ほかのマシンの端末。キーは、どこから見ても同じ `<core の id>/<その core での住所>`。
 * `address` は、置いたマシンから見た住所（`server/t7`）。
 */
type Guest = { address: string; title: string };
/** `baseline` は、比べた前の見回りの `at`。 */
type Notice = { kind: Kind; message: string; baseline: number };

/** その種類をオンにしたあとの見回りと比べて、変わったものだけを知らせる。オンにする前から待っている端末では鳴らさない。 */
export const wants = (to: Subscriber, kind: Kind, baseline: number): boolean => to[kind] && to.since[kind] <= baseline;

/** 前の見回りから、入力待ちか完了になった端末。初めてか、core が替わっていたら、覚えるだけにする。 */
export function changes(previous: Snapshot | undefined, core: string, terminals: readonly Terminal[]) {
  const before = previous?.core === core ? previous.stamps : null;
  const stamps = new Map<string, Stamp>();
  const changed = new Map<string, Kind>();
  for (const terminal of terminals) {
    const { address, turn, statusMs } = terminal;
    const status = agentStatus(terminal);
    stamps.set(address, { status, turn, statusMs });
    if (!before || (status !== "blocked" && status !== "done")) continue;
    const old = before.get(address);
    // 終えた回を伝えたあとに、プログラムの言葉が done から idle に変わることがある。同じ回の完了は 1 度だけ知らせる。
    // 入力待ちは、同じ回の中で何度も起きるので、時刻も比べる。
    const again = status === "blocked" && old?.statusMs !== statusMs;
    if (old?.status !== status || old.turn !== turn || again) changed.set(address, status);
  }
  return { stamps, changed };
}

type Reader = Pick<HcConnection, "hello" | "listTerminals" | "listMachines"> & {
  getDocument(name: typeof LAYOUT_DOCUMENT): ReturnType<HcConnection["getDocument"]>;
};

function bodyOf(kind: Kind, terminals: readonly Terminal[], address: string): string {
  if (kind === "done") return "Finished";
  const terminal = terminals.find((terminal) => terminal.address === address);
  return terminal?.status?.state === "error" ? "Stopped with an error" : "Waiting for input";
}

/** sw.js が読む形。端末の中身は入れない。 */
const messageOf = (machine: string, address: string, title: string, body: string) => JSON.stringify({ machine, address, title, body });

/** `address` が別のマシンの端末なら、`Snapshot.guests` のキー。 */
function guestKey(address: string, machines: readonly AddedMachine[]): string | null {
  const slash = address.indexOf("/");
  const machine = machines.find(({ name }) => name === address.slice(0, slash));
  return slash >= 0 && machine ? `${machine.core.id}/${address.slice(slash + 1)}` : null;
}

/**
 * マシン 1 台を調べる。並びは、知らせることがありそうなときと、別のマシンのエージェントが見えるときだけ読む。
 * `unplaced` は、知らせることがあるのに、このマシンのどのタブにもない端末。
 */
export async function inspect(
  connection: Reader,
  machine: string,
  previous: Snapshot | undefined,
  at: number,
  subscribers: readonly Subscriber[],
) {
  const terminals = await connection.listTerminals();
  const core = connection.hello.core.id;
  const { stamps, changed } = changes(previous, core, terminals);
  const notices: Notice[] = [];
  const guests = new Map<string, Guest>();
  const baseline = previous?.at ?? 0;
  const isWanted = (kind: Kind) => subscribers.some((to) => wants(to, kind, baseline));
  const unplaced = new Map([...changed].filter(([, kind]) => isWanted(kind)));
  const hasGuests = terminals.some((terminal) => terminal.address.includes("/") && agentStatus(terminal) !== null);
  if (unplaced.size > 0 || hasGuests) {
    const machines = hasGuests ? await connection.listMachines() : [];
    const { value } = await connection.getDocument(LAYOUT_DOCUMENT);
    // アプリがまだ拾っていない端末も、画面と同じに、ラベルの space とタブにあるとみなす。
    const { spaces } = withLabeledTabs({ spaces: readLayout(value), placed: new Set() }, terminals);
    for (const { space, address } of terminalPlaces(spaces)) {
      const title = spaceName(space, terminals).slice(0, 200);
      const key = guestKey(address, machines);
      if (key) guests.set(key, { address, title });
      const kind = unplaced.get(address);
      if (!kind) continue;
      unplaced.delete(address);
      notices.push({ kind, baseline, message: messageOf(machine, address, title, bodyOf(kind, terminals, address)) });
    }
  }
  const snapshot: Snapshot = { at, core, stamps, guests };
  return { snapshot, notices, unplaced: [...unplaced].map(([address, kind]) => ({ address, kind, body: bodyOf(kind, terminals, address) })) };
}

export type Visit = { machine: string; baseline: number } & Awaited<ReturnType<typeof inspect>>;

/**
 * 届かないマシンの space に置いてある端末を、その端末が動くマシンの側から知らせる。Mac を閉じている間も、Mac の space に
 * 置いたサーバーの端末を知らせるため。どこにも置いていない端末は、エージェントが裏で動かしていることが多いので知らせない。
 *
 * `asleep` は、届かないマシンを最後に見たときのもの。知らせた端末の分を書き換えるので、呼んだ側が書き戻す。
 * そのマシンに届いたとき、同じことをもう一度知らせないため。
 */
export function noticesForAsleep(visits: readonly Visit[], asleep: readonly Snapshot[]): Notice[] {
  return visits.flatMap(({ machine, baseline, snapshot, unplaced }) =>
    unplaced.flatMap(({ address, kind, body }) => {
      const stamp = snapshot.stamps.get(address);
      const holders = asleep.flatMap((seen) => {
        const guest = seen.guests.get(`${snapshot.core}/${address}`);
        if (guest && stamp) seen.stamps.set(guest.address, stamp);
        return guest ?? [];
      });
      return holders.slice(0, 1).map(({ title }) => ({ kind, baseline, message: messageOf(machine, address, title, body) }));
    }),
  );
}

const NO_ANSWER = "No answer within 25 seconds";

/** マシンにつないで `read` を 1 度呼び、切る。つなげないか、25 秒で終わらなければ、わけを持って reject する。 */
export async function withConnection(
  prepare: () => Promise<Dial>,
  read: (connection: Reader) => Promise<Awaited<ReturnType<typeof inspect>>>,
) {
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
