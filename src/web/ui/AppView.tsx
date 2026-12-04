import { useLayoutEffect, useRef } from "preact/hooks";
import type { App } from "../app.ts";
import type { Machine } from "../machine.ts";
import type { Pane, Target } from "../pane.ts";
import { filesIn } from "../prepare.ts";
import { useStore } from "../store.ts";
import { nameOf, statusOf } from "../terminals.ts";
import { FileButton, SendingNotice, sendFiles } from "./Files.tsx";
import { focusesTerminal } from "./focus.ts";
import { KeyBar } from "./KeyBar.tsx";
import { endLabel, PaneNotice } from "./messages.tsx";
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
      return <Workspace app={app} machines={state.machines} pane={state.pane} />;
  }
}

type WorkspaceProps = { readonly app: App; readonly machines: readonly Machine[]; readonly pane: Pane };

/** 広い画面では一覧と端末が並ぶ。狭い画面では、端末を選ぶまでは一覧、選んだら端末だけが見える。 */
function Workspace({ app, machines, pane }: WorkspaceProps) {
  const state = useStore(pane.state);
  const target = state.kind === "empty" ? null : state.target;
  const select = (target: Target) => {
    app.open(target);
    if (focusesTerminal()) pane.focus();
  };
  const main = useRef<HTMLElement>(null);
  const onTerminal = ({ target }: DragEvent) => pane.target !== null && main.current?.contains(target as Node) === true;
  // 端末の外に落とされたファイルも受ける。受けないと、ブラウザがこの画面を閉じて、そのファイルを開く。
  const dragOver = (event: DragEvent) => {
    if (!event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = onTerminal(event) ? "copy" : "none";
  };
  const drop = (event: DragEvent) => {
    if (!event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    if (onTerminal(event)) sendFiles(pane, filesIn(event.dataTransfer), pane.target);
  };
  return (
    <div class="workspace" data-view={target ? "terminal" : "list"} onDragOver={dragOver} onDrop={drop}>
      <TerminalList machines={machines} selected={target} notice={<SendingNotice pane={pane} />} onSelect={select}>
        <Unregister app={app} />
      </TerminalList>
      <main class="main" aria-label="端末" ref={main}>
        {/* 選ぶ前から場所を取っておく。選んでから広さが変わると、端末の大きさが 2 度変わる。 */}
        <header class="bar">
          {target && (
            <TerminalTitle
              target={target}
              ended={state.kind === "ended" ? endLabel(state.reason) : null}
              onBack={() => app.backToList()}
            />
          )}
          {target && <FileButton pane={pane} />}
        </header>
        <div class="stage">
          <ScreenArea pane={pane} />
          {!target && <p class="choose">端末を選んでください</p>}
          <div class="notices">
            <PaneNotice state={state} takeSize={() => pane.takeSize()} />
            <SendingNotice pane={pane} />
          </div>
        </div>
        <KeyBar key={target && `${target.machine.name}/${target.address}`} pane={pane} />
      </main>
    </div>
  );
}

type TitleProps = { readonly target: Target; readonly ended: string | null; readonly onBack: () => void };

function TerminalTitle({ target, ended, onBack }: TitleProps) {
  const terminals = useStore(target.machine.terminals);
  const terminal = terminals.find(({ address }) => address === target.address);
  const status = terminal ? statusOf(terminal) : null;
  return (
    <>
      <button type="button" class="back" onClick={onBack}>
        ‹ 一覧
      </button>
      <h2>{terminal ? nameOf(terminal) : target.address}</h2>
      {ended && <span class="status idle">{ended}</span>}
      {!ended && status && <span class={`status ${status.word}`}>{status.label}</span>}
    </>
  );
}

function ScreenArea({ pane }: { pane: Pane }) {
  const area = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => (area.current ? pane.mount(area.current) : undefined), [pane]);
  // 選ぶ前の xterm は見えない。Tab で入ると、xterm が Tab を受け取るので出られなくなる。
  // 描き直しを待たずに変えないと、選んですぐの pane.focus() が効かない。
  useLayoutEffect(() => {
    const update = () => area.current?.toggleAttribute("inert", pane.target === null);
    update();
    return pane.state.subscribe(update);
  }, [pane]);
  return <div class="screen" ref={area} />;
}
