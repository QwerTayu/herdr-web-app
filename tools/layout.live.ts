// 手元の core にある、本物の Herdr アプリの並びを読む確かめ。`npm run test:live` で動かす。
// 仕事で使っている並びなので、読むだけの 4 つの呼び出しに限り、数だけを出す。名前・題・フォルダ・住所は出さない。
import { FrameDecoder, HcConnection, LAYOUT_DOCUMENT, type LayoutNode, readLayout, type Terminal } from "../src/protocol/index.ts";
import { readAddedMachines } from "../src/protocol/model.ts";
import { panesOf, placePanes } from "../src/web/layout.ts";
import { agentGroups, findTerminal, type Source, unplacedTerminals } from "../src/web/overview.ts";
import { coreIsRunning, localCore } from "./dev-bridge/machines.ts";

const TIMEOUT_MS = 10_000;
const ALLOWED = ["terminal.list", "doc.get", "events.subscribe"];

if (!coreIsRunning()) throw new Error("herdr-core が動いていない。動かしてから、もう一度試す。");
setTimeout(() => {
  throw new Error("時間切れ");
}, TIMEOUT_MS).unref();

/** 許した呼び出しのほかは、core に届く前に止める。 */
function openReadOnly(): Promise<HcConnection> {
  const decoder = new FrameDecoder();
  let helloSent = false;
  let link: ReturnType<typeof localCore>;
  return HcConnection.open({
    listen({ receive, closed }) {
      link = localCore(receive, (code) => closed(`hc connect が終わった（${code}）`));
    },
    send(bytes) {
      // 最初の 1 行は hello。
      for (const frame of helloSent ? decoder.push(bytes) : []) {
        const method = frame.kind === "data" && frame.channel === 0 && JSON.parse(new TextDecoder().decode(frame.data)).method;
        if (frame.kind !== "credit" && !ALLOWED.includes(method)) throw new Error(`許していない呼び出し: ${method || frame.kind}`);
      }
      helloSent = true;
      link.write(bytes);
    },
    close: () => link.end(),
  });
}

const count = <T>(items: readonly T[], match: (item: T) => boolean) => items.filter(match).length;
const walk = (node: LayoutNode): LayoutNode[] => [node, ...(node.kind === "pane" ? [] : node.children.flatMap(walk))];

const connection = await openReadOnly();
const terminals = await new Promise<readonly Terminal[]>((resolve, reject) => {
  connection.subscribe((event) => event.kind === "snapshot" && resolve(event.terminals)).catch(reject);
});
const { value, version } = await connection.getDocument(LAYOUT_DOCUMENT);
const listed = (await connection.call("terminal.list")) as { machines: unknown };
const machines = readAddedMachines(listed.machines, "terminal.list.machines");
connection.close();

const spaces = readLayout(value);
const tabs = spaces.flatMap((space) => space.tabs);
const nodes = tabs.flatMap(({ root }) => walk(root));
const panes = tabs.flatMap(panesOf);
const local: Source = { name: "local", online: true, terminals, layout: { spaces, core: connection.hello.core, machines, placed: new Set() } };

const addresses = panes.flatMap(({ content }) => (content.kind === "terminal" ? [content.address] : []));
const unplaced = unplacedTerminals([local]);
const isRelayed = (address: string) => address.includes("/");
/** px の場所がないタブでは、見えている場所の面積を足すと、ちょうどタブ 1 つ分になる。 */
const isCovered = (area: number) => Math.abs(area - 1) < 1e-9;
const areas = tabs
  .filter(({ root }) => panesOf({ id: "", name: "", root }).length > 0 && !walk(root).some(({ size }) => "px" in size))
  .map((tab) => placePanes(tab).reduce((sum, { rect }) => sum + rect.width.share * rect.height.share, 0));

console.log(`herdr-core ${connection.hello.version}`);
console.log(`文書 ${value === null ? "なし" : `${JSON.stringify(value).length} 文字、書き換え ${version} 回`}`);
console.log(`space ${spaces.length}（名前なし ${count(spaces, ({ name }) => !name)}）`);
console.log(`タブ ${tabs.length}（名前なし ${count(tabs, ({ name }) => !name)}）`);
for (const kind of ["row", "column", "stack"]) console.log(`${kind} ${count(nodes, (node) => node.kind === kind)}`);
for (const kind of ["terminal", "mod", "unknown"]) {
  console.log(`場所（${kind}） ${count(panes, ({ content }) => content.kind === kind)}`);
}
console.log(`px の長さ ${count(nodes, ({ size }) => "px" in size)}、隠した場所 ${count(nodes, ({ hidden }) => hidden)}`);
console.log(`面積を足すとタブ 1 つ分になるタブ ${count(areas, isCovered)} / ${areas.length}`);
console.log(`並びにある端末 ${new Set(addresses).size}、うち別のマシンのもの ${count(addresses, isRelayed)}、もうないもの ${count(addresses, (address) => !findTerminal([local], { machine: "local", address }))}`);
console.log(`動いている端末 ${count(terminals, ({ state }) => state === "live")}、うち別のマシンのもの ${count(terminals, ({ state, address }) => state === "live" && isRelayed(address))}`);
console.log(`どのタブにもない端末 ${unplaced.length}、うち別のマシンのもの ${count(unplaced, ({ terminal }) => isRelayed(terminal.address))}`);
console.log(`core が足したマシン ${machines.length}`);
for (const { kind, agents } of agentGroups([local])) {
  console.log(`Agents（${kind}） ${agents.length}、その下の端末 ${agents.flatMap(({ helpers }) => helpers).length}`);
}
