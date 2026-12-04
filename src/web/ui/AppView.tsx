import type { App } from "../app.ts";
import { goToList } from "../navigation.ts";
import { findTerminal } from "../overview.ts";
import type { Pane, Target } from "../pane.ts";
import { filesIn } from "../prepare.ts";
import { useStore } from "../store.ts";
import { nameOf, statusOf } from "../terminals.ts";
import type { Workspace } from "../workspace.ts";
import { SendingNotice, sendFiles, useNoticeKey } from "./Files.tsx";
import { focusesTerminal } from "./focus.ts";
import { KeyBar } from "./KeyBar.tsx";
import { endLabel } from "./messages.tsx";
import { PaneView } from "./PaneView.tsx";
import { RegistrationForm, Unregister } from "./Registration.tsx";
import { Reload } from "./Reload.tsx";
import { TerminalList } from "./TerminalList.tsx";

export function AppView({ app }: { app: App }) {
  const state = useStore(app.state);
  switch (state.kind) {
    case "loading":
      return <p class="message">読み込んでいます。</p>;
    case "unreachable":
      return (
        <div class="message">
          <p>Hub に届きません。つながるまで試し続けます。</p>
          <Reload />
        </div>
      );
    case "signInNeeded":
      return (
        <p class="message">
          ログインが必要です。
          {state.unregistering &&
            `${state.unregistering === "all" ? "すべての" : "この"}ブラウザの登録は、まだ外せていません。ログインしてから、もう一度外してください。`}
          {/* ログインの画面は Hub の手前で出るので、ページを開き直す。 */}
          <button type="button" onClick={() => location.reload()}>
            ログインする
          </button>
        </p>
      );
    case "misconfigured":
      return (
        <div class="message">
          <p>Hub の設定が間違っています。</p>
          <p class="problem">{state.problem}</p>
          <p>README の「設定する」を見て、wrangler.jsonc か secret を直してください。</p>
          <button type="button" onClick={() => location.reload()}>
            もう一度試す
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

/** 広い画面では一覧と端末が並ぶ。狭い画面では、端末を選ぶまでは一覧、選んだら端末だけが見える。 */
function WorkspaceView({ app, workspace }: WorkspaceProps) {
  const { sources, opened } = useStore(workspace.state);
  const left = useStore(workspace.panes.left);
  const view = opened?.kind === "view" ? opened : null;
  const active = view?.active ?? null;
  useNoticeKey(active);
  const select = ({ machine, address }: Target) => {
    const found = findTerminal(sources, { machine: machine.name, address });
    if (!found) return;
    workspace.openTerminal(found);
    if (focusesTerminal()) workspace.panes.active?.focus();
  };

  /** 落とす先の端末。端末の外なら null。 */
  const paneAt = ({ target }: DragEvent): Pane | null => {
    const id = (target as Element).closest?.("[data-pane]")?.getAttribute("data-pane");
    return [...(view?.panes.values() ?? [])].find((pane) => pane.id === id) ?? null;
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
    workspace.choose(pane.key);
    sendFiles(pane, filesIn(event.dataTransfer));
  };

  const leftNotices = left.map((files, index) => <SendingNotice key={index} files={files} back={active} />);
  return (
    <div class="workspace" data-view={opened ? "terminal" : "list"} onDragOver={dragOver} onDrop={drop}>
      <TerminalList machines={workspace.machines} selected={active?.target ?? null} notice={leftNotices} onSelect={select}>
        <Unregister app={app} />
      </TerminalList>
      <main class="main" aria-label="端末">
        {/* 選ぶ前から場所を取っておく。選んでから広さが変わると、端末の大きさが 2 度変わる。 */}
        <header class="bar">{active && <TerminalTitle pane={active} onBack={goToList} />}</header>
        <div class="stage">
          {view?.view.slots.map(({ id, rect, content }) => {
            const pane = content.kind === "terminal" ? view.panes.get(content.terminal.key) : undefined;
            return pane && <PaneView key={id} pane={pane} rect={rect} active={active} />;
          })}
          {!opened && <p class="choose">端末を選んでください</p>}
          <div class="notices left">{leftNotices}</div>
        </div>
        <KeyBar pane={active} />
      </main>
    </div>
  );
}

function TerminalTitle({ pane, onBack }: { pane: Pane; onBack: () => void }) {
  const state = useStore(pane.state);
  const terminal = useStore(pane.target.machine.terminals).find(({ address }) => address === pane.target.address);
  const status = terminal ? statusOf(terminal) : null;
  const ended = state.kind === "ended" ? endLabel(state.reason) : null;
  return (
    <>
      <button type="button" class="back" onClick={onBack}>
        ‹ 一覧
      </button>
      <h2>{terminal ? nameOf(terminal) : pane.target.address}</h2>
      {ended && <span class="status idle">{ended}</span>}
      {!ended && status && <span class={`status ${status.word}`}>{status.label}</span>}
    </>
  );
}
