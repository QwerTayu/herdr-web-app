import { describe, expect, test } from "vitest";
import { readLayout, type Terminal } from "../protocol/index.ts";
import { withoutEnded } from "./ended.ts";
import type { MachineLayout } from "./layout-watch.ts";
import { terminal } from "./test/fake-hub.ts";

const block = (address: string, rest: object = {}) => ({ id: `p-${address}`, type: "block", content: { terminal: address }, ...rest });
const mod = (id: string) => ({ id, type: "block", content: { mod: "md-preview" } });
const tab = (id: string, ...children: object[]) => ({ id, name: id, root: { id: `r-${id}`, type: "row", children } });

/** space の名前と、その中のタブ。 */
function layoutOf(spaces: Record<string, object[]>): MachineLayout {
  const value = { spaces: Object.entries(spaces).map(([id, tabs]) => ({ id, name: id, tabs })) };
  return { spaces: readLayout(value), core: { id: "core", name: "box" }, machines: [], placed: new Set() };
}

/** space ごとの、タブの名前と、その中の端末。 */
const shapeOf = ({ spaces }: MachineLayout) =>
  Object.fromEntries(
    spaces.map((space) => [
      space.id,
      Object.fromEntries(space.tabs.map((tab) => [tab.id, [...walk(tab.root)]])),
    ]),
  );

function* walk(node: { kind: string; children?: readonly object[]; content?: { kind: string; address?: string } }): Generator<string> {
  if (node.kind === "pane") return yield node.content?.kind === "terminal" ? (node.content.address ?? "?") : node.content?.kind === "mod" ? "mod" : "?";
  for (const child of node.children ?? []) yield* walk(child as Parameters<typeof walk>[0]);
}

const live = (...addresses: string[]): Terminal[] => addresses.map((address) => terminal(address));
const ended = (...addresses: string[]): Terminal[] => addresses.map((address) => terminal(address, { state: "finished" }));

describe("終わった端末", () => {
  test("その場所だけをタブから外す", () => {
    const layout = layoutOf({ web: [tab("dev", block("t1"), block("t2"))] });
    expect(shapeOf(withoutEnded(layout, [...ended("t1"), ...live("t2")]))).toEqual({ web: { dev: ["t2"] } });
  });

  test("場所のなくなったタブを閉じ、タブのなくなった space も閉じる", () => {
    const layout = layoutOf({ web: [tab("dev", block("t1")), tab("logs", block("t2"))], notes: [tab("draft", block("t3"))] });
    expect(shapeOf(withoutEnded(layout, [...ended("t1", "t3"), ...live("t2")]))).toEqual({ web: { logs: ["t2"] } });
  });

  test("mod だけが残るタブは、閉じない", () => {
    const layout = layoutOf({ web: [tab("dev", block("t1"), mod("md"))] });
    expect(shapeOf(withoutEnded(layout, ended("t1")))).toEqual({ web: { dev: ["mod"] } });
  });

  test("一覧にない端末は、終わったとは限らないので、そのまま残す", () => {
    const layout = layoutOf({ web: [tab("dev", block("gone"))] });
    expect(shapeOf(withoutEnded(layout, ended("t1")))).toEqual({ web: { dev: ["gone"] } });
  });

  test("外すものがなければ、同じ並びをそのまま返す", () => {
    const layout = layoutOf({ web: [tab("dev", block("t1"))] });
    expect(withoutEnded(layout, live("t1"))).toBe(layout);
    expect(withoutEnded(layout, [])).toBe(layout);
  });

  test("重ねた場所では、見せていた端末が終わると、残っているものを見せる", () => {
    const stack = { id: "s", type: "stack", active: "p-t1", children: [block("t1"), block("t2")] };
    const layout = layoutOf({ web: [tab("dev", stack)] });
    const [space] = withoutEnded(layout, [...ended("t1"), ...live("t2")]).spaces;
    const root = space?.tabs[0]?.root;
    const shown = root?.kind === "row" ? root.children[0] : null;
    expect(shown?.kind === "stack" && { children: [...walk(shown)], active: shown.active }).toEqual({ children: ["t2"], active: "p-t2" });
  });
});
