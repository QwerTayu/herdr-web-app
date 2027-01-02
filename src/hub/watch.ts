import { HcConnection, LAYOUT_DOCUMENT, readLayout, type Terminal, type TransportReceiver } from "../protocol/index.ts";
import { agentStatus, spaceName, terminalPlaces } from "../protocol/places.ts";
import type { Dial } from "./pipe.ts";
import type { Destination } from "./push.ts";

type Stamp = { status: ReturnType<typeof agentStatus>; turn: number; statusMs: number | null };
export type Snapshot = { epoch: string; core: string; stamps: Map<string, Stamp> };
type Kind = "blocked" | "done";
type Notice = { kind: Kind; message: string };

export function changes(previous: Snapshot | undefined, epoch: string, core: string, terminals: readonly Terminal[]) {
  const before = previous?.epoch === epoch && previous.core === core ? previous.stamps : null;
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
  return { snapshot: { epoch, core, stamps }, changed };
}

type Reader = Pick<HcConnection, "hello" | "listTerminals"> & {
  getDocument(name: typeof LAYOUT_DOCUMENT): ReturnType<HcConnection["getDocument"]>;
};

export async function inspect(connection: Reader, machine: string, previous: Snapshot | undefined, epoch: string, targets: Destination[]) {
  const terminals = await connection.listTerminals();
  const { snapshot, changed } = changes(previous, epoch, connection.hello.core.id, terminals);
  const notices: Notice[] = [];
  if ([...changed.values()].some((kind) => targets.some((to) => to[kind]))) {
    const { value } = await connection.getDocument(LAYOUT_DOCUMENT);
    for (const { space, address } of terminalPlaces(readLayout(value))) {
      const kind = changed.get(address);
      if (!kind || !targets.some((to) => to[kind])) continue;
      changed.delete(address);
      const name = spaceName(space, terminals);
      const title = (name.startsWith("/") ? name.split(/[\\/]/).filter(Boolean).pop() || "Herdr" : name).slice(0, 200);
      const body = kind === "blocked" ? "Waiting for input" : "Finished";
      notices.push({ kind, message: JSON.stringify({ machine, address, title, body }) });
    }
  }
  return { snapshot, notices };
}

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
    if (finished) throw new Error();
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
        if (receiver) receiver.closed(reason);
        else ready.reject(new Error(reason));
      },
    });
    return read(await ready.promise);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error()), 25_000);
  });
  try {
    return await Promise.race([run(), timeout]);
  } finally {
    clearTimeout(timer);
    end();
  }
}

type Subscriber = { epoch: string; to: Destination };
export async function survey(
  subscribers: Subscriber[],
  machines: string[],
  visit: (name: string, epoch: string, targets: Destination[]) => Promise<Notice[]>,
) {
  const epoch = subscribers[0]?.epoch;
  if (!epoch) return [];
  const targets = subscribers.map(({ to }) => to);
  const results = await Promise.allSettled(machines.map((name) => visit(name, epoch, targets)));
  return results.flatMap((result) => (result.status === "fulfilled" ? result.value : []));
}
