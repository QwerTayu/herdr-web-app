import { describe, expect, test } from "vitest";
import { readLayout } from "../protocol/index.ts";
import type { Source } from "./overview.ts";
import { PANEL_WIDTH, SidePanels } from "./side-panels.ts";
import { terminal } from "./test/fake-hub.ts";
import { viewOf } from "./view.ts";

describe("開いたものを space ごとに覚える", () => {
  test("開いていなければ開き、ほかのものなら替え、同じものなら閉じる", () => {
    const panels = new SidePanels({ open: [], width: PANEL_WIDTH.initial });
    expect(panels.openIn("box", "web")).toBeNull();
    panels.toggle("box", "web", "files");
    expect(panels.openIn("box", "web")).toBe("files");
    panels.toggle("box", "web", "git-graph");
    expect(panels.openIn("box", "web")).toBe("git-graph");
    panels.toggle("box", "web", "git-graph");
    expect(panels.openIn("box", "web")).toBeNull();
  });

  test("シートの切り替えは、同じものを押しても閉じない", () => {
    const panels = new SidePanels({ open: [], width: PANEL_WIDTH.initial });
    panels.show("box", "web", "changes");
    panels.show("box", "web", "changes");
    expect(panels.openIn("box", "web")).toBe("changes");
    expect(panels.changes.get()).toBe(1);
  });

  test("space ごと、マシンごとに別々に覚える。閉じるのは、その space だけ", () => {
    const panels = new SidePanels({ open: [], width: PANEL_WIDTH.initial });
    panels.toggle("box", "web", "files");
    panels.toggle("box", "api", "changes");
    panels.toggle("other", "web", "git-graph");
    panels.close("box", "web");
    expect([panels.openIn("box", "web"), panels.openIn("box", "api"), panels.openIn("other", "web")]).toEqual([null, "changes", "git-graph"]);
  });

  test("変わるたびに知らせる。変わらなければ知らせない", () => {
    const panels = new SidePanels({ open: [], width: PANEL_WIDTH.initial });
    panels.toggle("box", "web", "files");
    panels.setWidth(400);
    expect(panels.changes.get()).toBe(2);
    panels.close("box", "api");
    panels.setWidth(400);
    expect(panels.changes.get()).toBe(2);
  });

  test("幅は狭めすぎない", () => {
    const panels = new SidePanels({ open: [], width: PANEL_WIDTH.initial });
    panels.setWidth(10);
    expect(panels.width).toBe(PANEL_WIDTH.least);
  });
});

describe("見せるもの", () => {
  const spaces = readLayout({ spaces: [{ id: "web", name: "web", tabs: [{ id: "dev", name: "dev", root: { id: "p", type: "block", content: { terminal: "t1" } } }] }] });
  const sources: Source[] = [
    {
      name: "box",
      online: true,
      terminals: [terminal("t1", { cwd: "/home/me/app" })],
      layout: { spaces, core: { id: "id-box", name: "box" }, machines: [], placed: new Set() },
    },
  ];
  const selection = { machine: "box", tab: "dev", address: "t1", viewer: null };
  const options = { zoomed: null, picked: new Set<string>(), panel: () => "changes" as const };

  test("広い画面では、space のフォルダを読むパネルを出す。タブの中の場所とは見分けが重ならない", () => {
    const view = viewOf(sources, selection, { ...options, wide: true });
    expect(view?.panel).toMatchObject({ id: "panel:changes", machine: "box", viewer: { kind: "changes" }, folder: { path: "/home/me/app" } });
    expect(view?.viewers.map(({ key }) => key)).not.toContain(view?.panel?.key);
    expect(view?.slots.map(({ content }) => content.kind)).toEqual(["terminal"]);
  });

  test("出すかは呼ぶ側が決める（狭い画面では、シートを開いている間だけ）", () => {
    expect(viewOf(sources, selection, { ...options, wide: false })?.panel?.id).toBe("panel:changes");
    expect(viewOf(sources, selection, { ...options, wide: true, panel: () => null })?.panel).toBeNull();
  });
});
