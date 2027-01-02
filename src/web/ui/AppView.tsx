import { useEffect } from "preact/hooks";
import type { Terminal } from "../../protocol/index.ts";
import type { App } from "../app.ts";
import { placePanes, spaceName, viewerName } from "../layout.ts";
import type { Machine } from "../machine.ts";
import type { SplitDirection } from "../maker.ts";
import { goToList } from "../navigation.ts";
import type { Pane } from "../pane.ts";
import { filesIn } from "../prepare.ts";
import { useStore } from "../store.ts";
import type { View } from "../view.ts";
import type { Workspace } from "../workspace.ts";
import { Alerts } from "./Alerts.tsx";
import { useCloseTab } from "./CloseTab.tsx";
import { Dividers } from "./Dividers.tsx";
import { LeftNotices, sendFiles, useNoticeKey } from "./Files.tsx";
import { goIn } from "./go.ts";
import { KeyBar } from "./KeyBar.tsx";
import { StatusMark } from "./Mark.tsx";
import { MACHINE_LABEL, Waiting } from "./messages.tsx";
import { MakerNotice, NewButton, useNewMenu } from "./NewMenu.tsx";
import { useOpenChoice } from "./OpenChoice.tsx";
import { EndLabel, OtherPlace, PaneView } from "./PaneView.tsx";
import { RegistrationForm } from "./Registration.tsx";
import { Settings } from "./Settings.tsx";
import { sidePanels } from "../side-panels.ts";
import { PanelButtons, PanelSheet, SheetButton, SidePanel } from "./SidePanel.tsx";
import { Reload } from "./Reload.tsx";
import { Sidebar } from "./Sidebar.tsx";
import { nameOfViewed, TabRow, TerminalRow } from "./Tabs.tsx";
import { ViewerView } from "./ViewerView.tsx";

export function AppView({ app }: { app: App }) {
  const state = useStore(app.state);
  switch (state.kind) {
    case "loading":
      return <p class="message">Loading…</p>;
    case "unreachable":
      return (
        <div class="message">
          <p>Can't reach the Hub. Retrying until it connects.</p>
          <Reload />
        </div>
      );
    case "signInNeeded":
      return (
        <p class="message">
          Login required.
          {state.unregistering &&
            ` ${state.unregistering === "all" ? "Registrations for all browsers haven't" : "This browser's registration hasn't"} been removed yet. Log in, then remove again.`}
          {/* ログインの画面は Hub の手前で出るので、ページを開き直す。 */}
          <button type="button" onClick={() => location.reload()}>
            Log in
          </button>
        </p>
      );
    case "misconfigured":
      return (
        <div class="message">
          <p>The Hub is misconfigured.</p>
          <p class="problem">{state.problem}</p>
          <p>Check the setup steps in docs/setup.md, then fix wrangler.jsonc or the secrets.</p>
          <button type="button" onClick={() => location.reload()}>
            Try again
          </button>
        </div>
      );
    case "registrationNeeded":
      return <RegistrationForm app={app} attempt={state.attempt} />;
    case "ready":
      return <WorkspaceView app={app} workspace={state.workspace} />;
  }
}

type WorkspaceProps = { readonly app: App; readonly workspace: Workspace };

/** 広い画面では、一覧と、分けて並べた端末が並ぶ。狭い画面では、選ぶまでは一覧、選んだら端末 1 つだけが見える。 */
function WorkspaceView({ app, workspace }: WorkspaceProps) {
  const { sources, opened } = useStore(workspace.state);
  const wide = useStore(workspace.wide);
  const left = useStore(workspace.panes.left);
  const shown = opened?.kind === "view" ? opened : null;
  const view = shown?.view ?? null;
  const active = shown?.active ?? null;
  /** 打つ先のビューアーの中身。 */
  const focusedViewer = view?.viewer ? (shown?.viewers.get(view.viewer.key) ?? null) : null;
  const go = goIn(workspace.panes);
  const menu = useNewMenu(workspace);
  const closing = useCloseTab(workspace);
  const choice = useOpenChoice(workspace);
  /** 「+」で足す先の space。 */
  const target = view?.place ? { machine: view.place.machine, space: view.place.space } : null;
  useNoticeKey(active);
  // 一覧と端末を行き来したら、前の画面で出した足す知らせは古い。あとで別の画面に突然出さない。
  const onList = !opened;
  useEffect(() => workspace.maker.dismiss(), [onList, workspace]);

  /** 落とす先の端末。端末の外なら null。 */
  const paneAt = ({ target }: DragEvent): Pane | null => {
    const id = target instanceof Element ? target.closest("[data-pane]")?.getAttribute("data-pane") : null;
    return [...(shown?.panes.values() ?? [])].find((pane) => pane.id === id) ?? null;
  };
  // 端末の外に落とされたファイルも受ける。受けないと、ブラウザがこの画面を閉じて、そのファイルを開く。
  const dragOver = (event: DragEvent) => {
    if (!event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = paneAt(event) ? "copy" : "none";
  };
  const drop = (event: DragEvent) => {
    if (!event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    const pane = paneAt(event);
    if (!pane) return;
    const files = filesIn(event.dataTransfer);
    workspace.choose(pane.key);
    sendFiles(pane, files);
  };

  const terminalsOf = (machine: string | undefined) => sources.find(({ name }) => name === machine)?.terminals ?? [];
  const isSplit = view?.place ? placePanes(view.place.tab).length > 1 : false;
  /**
   * 見出しの分割と閉じる。アプリに頼むので、アプリの並びにない仮の space と、全面にしているときは出さない。
   * 閉じるは、タブにほかの場所があるときだけ。最後の場所はタブの × で閉じる（space を閉じるなら人に聞く）。
   */
  const paneTools = (pane: string | null) => {
    const place = view?.place;
    if (!place || !pane || place.space.provisional || view.zoomed) return { split: null, close: null };
    return {
      split: (direction: SplitDirection) => void workspace.maker.splitPane(place.machine, pane, direction),
      close: isSplit ? () => void workspace.maker.closePane(place.machine, pane) : null,
    };
  };
  /** 右のパネル。広い画面だけ。 */
  const panel = view?.panel ?? null;
  /** 狭い画面で、シートに出しているパネルの中身。 */
  const sheetModel = !wide && panel ? (shown?.viewers.get(panel.key) ?? null) : null;
  const panelKind = panel && (panel.viewer.kind === "files" || panel.viewer.kind === "changes" || panel.viewer.kind === "git-graph") ? panel.viewer.kind : null;
  const panelWidth = sidePanels.width;
  const leftNotices = () => left.length > 0 && <LeftNotices left={left} sources={sources} back={active} />;
  /** 見えなくなった端末の知らせを、自分の知らせの下に出す端末。 */
  const host = active ?? shown?.panes.values().next().value ?? null;
  /** 見ていない端末の知らせ。端末の側が見えていればその右下、狭い画面の一覧では一覧の下に出す。 */
  const alerts = <Alerts workspace={workspace} go={go} />;
  const alertsOnStage = wide || opened !== null;
  return (
    <div class="workspace" data-wide={wide} data-view={opened ? "terminal" : "list"} onDragOver={dragOver} onDrop={drop}>
      <Sidebar
        workspace={workspace}
        go={go}
        notice={
          <>
            {/* 狭い画面では、一覧を出している間 `.main` が隠れる。足す知らせは、押した画面に出す。 */}
            {!wide && <MakerNotice workspace={workspace} />}
            {leftNotices()}
          </>
        }
        settings={<Settings app={app} sheet={!wide} />}
        plus={(!wide || !target) && <NewButton control={menu} target={null} />}
        newSpace={menu.newSpace}
      />
      <main class="main" aria-label="Terminal">
        <div class="top">
          {!wide && (
            <header class="bar">
              <button type="button" class="back" onClick={goToList}>
                ‹ List
              </button>
              {view && <Title view={view} terminals={terminalsOf(view.place?.machine)} pane={active} />}
              {!view && <span class="grow" />}
              {view?.place && (
                <SheetButton open={panel !== null} toggle={() => (panel ? workspace.closeSheet() : workspace.openSheet())} />
              )}
              <NewButton control={menu} target={target} />
            </header>
          )}
          {view?.place &&
            (() => {
              const tabs = (
                <TabRow
                  place={view.place}
                  terminals={terminalsOf(view.place.machine)}
                  workspace={workspace}
                  go={go}
                  plus={wide && <NewButton control={menu} target={target} />}
                  closing={closing}
                />
              );
              // 狭い画面の CSS は、タブの段が `.top` のすぐ下にあるものとして並べる（横向きの iPhone）。
              if (!wide) return tabs;
              return (
                <div class="tab-bar">
                  {tabs}
                  <PanelButtons open={panelKind} toggle={(kind) => workspace.togglePanel(kind)} />
                </div>
              );
            })()}
          {view && !wide && <TerminalRow view={view} workspace={workspace} go={go} />}
        </div>
        <div class="stage" data-panel={wide && panel !== null} style={wide && panel ? { "--panel-width": `${panelWidth}px` } : undefined}>
          <MakerNotice workspace={workspace} />
          {choice.notice}
          <div class="slots">
            {view?.slots.map(({ id, pane: paneId, rect, content }) => {
              if (content.kind === "unknown") return <OtherPlace key={id} rect={rect} />;
              const tools = paneTools(paneId);
              if (content.kind === "viewer") {
                const { key } = content.viewer;
                const head = wide && {
                  zoomed: view.zoomed,
                  toggleZoom: isSplit || view.zoomed ? () => go(() => workspace.toggleZoom(key)) : null,
                  ...tools,
                };
                return (
                  <ViewerView
                    key={id}
                    viewed={content.viewer}
                    rect={rect}
                    model={shown?.viewers.get(key) ?? null}
                    isTarget={view.viewer?.key === key}
                    head={head || null}
                    choose={() => go(() => workspace.chooseViewer(key))}
                  />
                );
              }
              const { key } = content.terminal;
              const pane = shown?.panes.get(key);
              if (!pane) return null;
              const head = wide && {
                zoomed: view.zoomed,
                toggleZoom: isSplit || view.zoomed ? () => go(() => workspace.toggleZoom(key)) : null,
                choose: () => go(() => workspace.choose(key)),
                ...tools,
              };
              return (
                <PaneView key={id} pane={pane} viewed={content.terminal} rect={rect} active={active} head={head || null}>
                  {pane === host && left.length > 0 && <div class="left">{leftNotices()}</div>}
                </PaneView>
              );
            })}
            {wide && view?.place && !view.zoomed && view.slots.length > 1 && <Dividers machine={view.place.machine} tab={view.place.tab} />}
          </div>
          {!wide && panel && (
            <PanelSheet
              viewed={panel}
              model={sheetModel}
              show={(kind) => workspace.showPanel(kind)}
              close={() => workspace.closeSheet()}
            />
          )}
          {wide && panel && (
            <SidePanel
              key={panel.key}
              viewed={panel}
              model={shown?.viewers.get(panel.key) ?? null}
              width={panelWidth}
              close={() => workspace.closePanel()}
            />
          )}
          {alertsOnStage && alerts}
          {!opened && <p class="choose">Choose a terminal</p>}
          {view?.slots.length === 0 && <p class="choose">Nothing in this tab</p>}
          {!host && (
            <div class="notices left">
              {opened?.kind === "waiting" && <Waiting machine={opened.machine} online="Opening…" />}
              {leftNotices()}
            </div>
          )}
        </div>
        {wide && <Foot machines={workspace.machines} view={view} />}
        {/* シートを開いている間は、下の帯もシートの操作にする。端末には打たない。 */}
        {sheetModel && panel ? (
          <KeyBar pane={null} viewer={sheetModel} viewerKey={panel.key} />
        ) : (
          <KeyBar pane={active} viewer={focusedViewer} viewerKey={view?.viewer?.key ?? null} />
        )}
      </main>
      {!alertsOnStage && alerts}
      {menu.overlay}
      {closing.overlay}
      {choice.overlay}
    </div>
  );
}

type TitleProps = {
  readonly view: View;
  /** 開いているタブのマシンの端末。 */
  readonly terminals: readonly Terminal[];
  readonly pane: Pane | null;
};

/** 狭い画面の見出し。space の名前と、見ている端末の状態。 */
function Title({ view: { place, active }, terminals, pane }: TitleProps) {
  return (
    <>
      <h2>{place ? spaceName(place.space, terminals) : active && nameOfViewed(active)}</h2>
      {pane && <EndLabel pane={pane} />}
      <StatusMark status={active?.status ?? null} idle />
    </>
  );
}

/** 広い画面の下の段。マシンとつながっているかと、打つ先。 */
function Foot({ machines, view }: { machines: readonly Machine[]; view: View | null }) {
  return (
    <footer class="foot">
      {machines.map(({ name, state }) => {
        const { kind } = state.get();
        return (
          <span key={name} data-state={kind}>
            {name} {MACHINE_LABEL[kind]}
          </span>
        );
      })}
      {view && <span class="name">Typing to: {targetName(view)}</span>}
    </footer>
  );
}

function targetName({ active, viewer }: View): string {
  if (active) return nameOfViewed(active);
  return viewer ? `${viewerName(viewer.viewer)} (viewer)` : "None";
}
