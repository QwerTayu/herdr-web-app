import type { Terminal, TerminalEvent } from "../protocol/index.ts";

/** core から届いた変化を、手元の一覧に当てはめる。終わった端末も残る。 */
export function applyEvent(terminals: readonly Terminal[], event: TerminalEvent): readonly Terminal[] {
  switch (event.kind) {
    case "snapshot":
      return event.terminals;
    case "put": {
      const { terminal } = event;
      if (!terminals.some(({ address }) => address === terminal.address)) return [...terminals, terminal];
      return terminals.map((known) => (known.address === terminal.address ? terminal : known));
    }
    case "update":
      return terminals.map((known) => (known.address === event.address ? { ...known, ...event.fields } : known));
    case "remove":
      return terminals.filter(({ address }) => address !== event.address);
    case "heartbeat":
      return terminals;
  }
}

/** プログラムが自分で伝える状態。人を待っているものから並べてある。 */
const STATUS = [
  { word: "blocked", label: "入力待ち" },
  { word: "error", label: "エラー" },
  { word: "done", label: "完了" },
  { word: "working", label: "作業中" },
  { word: "idle", label: "待機" },
] as const;

export type Status = (typeof STATUS)[number];

/** 伝えていないか、知らない言葉なら null。 */
export function statusOf(terminal: Terminal): Status | null {
  return STATUS.find(({ word }) => word === terminal.status?.state) ?? null;
}

/** 一覧に出す端末。人を待っているものが先で、同じ状態なら core の順のまま。終わった端末は出さない。 */
export function listed(terminals: readonly Terminal[]): Terminal[] {
  const order: readonly (Status | null)[] = [...STATUS, null];
  return terminals
    .filter((terminal) => terminal.state === "live")
    .sort((a, b) => order.indexOf(statusOf(a)) - order.indexOf(statusOf(b)));
}

/** 付けた名前か、プログラムが出した題。どちらもなければ、フォルダとプログラムの名前。 */
export function nameOf(terminal: Terminal): string {
  // 見えない文字を落とす。絵文字をつなぐ U+200D は、文字の間にあれば残す。
  // 題の頭の絵記号と点字は、作業中の合図に動き続けることがある。状態は別に出すので落とす。
  const title = terminal.title
    .replace(/(?!\u200d)[\p{Cf}\p{Cc}]/gu, "")
    .replace(/^[\u2700-\u28ff]\s+/, "")
    .replace(/^[\s\u200d]+|[\s\u200d]+$/g, "");
  const program = terminal.foreground?.name || terminal.argv[0]?.split("/").at(-1) || terminal.address;
  return terminal.name || title || `${pathOf(terminal).split("/").at(-1) || "/"} (${program})`;
}

/** 長ければ、後ろの 2 つのフォルダだけにする。core の先にある別のマシンなら、その名前を付ける。 */
export function folderOf(terminal: Terminal): string {
  const path = pathOf(terminal);
  const parts = path.split("/");
  const folder = parts.length > 3 ? `…/${parts.slice(-2).join("/")}` : path;
  const slash = terminal.address.lastIndexOf("/");
  return slash < 0 ? folder : `${terminal.address.slice(0, slash)}: ${folder}`;
}

/** 今いるフォルダ。ホームは ~ にする。 */
function pathOf(terminal: Terminal): string {
  return (terminal.foreground?.cwd || terminal.cwd).replace(/^\/(Users|home)\/[^/]+(?=\/|$)/, "~");
}
