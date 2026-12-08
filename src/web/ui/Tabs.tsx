import type { ComponentChildren } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";
import type { Terminal } from "../../protocol/index.ts";
import { type AgentStatus, firstViewerOf, leadOf, tabName, tabStatus, viewerName } from "../layout.ts";
import type { TabPlace } from "../overview.ts";
import { shortNameOf } from "../terminals.ts";
import { choicesOf, type View, type ViewedTerminal } from "../view.ts";
import type { Workspace } from "../workspace.ts";
import type { CloseTabControl } from "./CloseTab.tsx";
import { keepFocus } from "./focus.ts";
import type { Go } from "./go.ts";
import { Icon } from "./Icon.tsx";
import { ProgramIcon, StatusMark } from "./Mark.tsx";
import { ViewerIcon } from "./ViewerView.tsx";

type TabProps = {
  readonly name: string;
  readonly status: AgentStatus | null;
  /** プログラムか mod の絵。 */
  readonly icon: ComponentChildren;
  readonly isCurrent: boolean;
  readonly press: () => void;
  /** アプリがまだ並びに入れていない、仮のタブ。 */
  readonly provisional?: boolean;
  /** × を押したとき。× を出さないなら null。 */
  readonly close?: (() => void) | null;
};

function Tab({ name, status, icon, isCurrent, press, provisional = false, close = null }: TabProps) {
  const button = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (isCurrent) button.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [isCurrent, name]);
  const tab = (
    <button
      type="button"
      class="tab"
      ref={button}
      aria-current={isCurrent}
      data-provisional={provisional || undefined}
      title={provisional ? `${name} (not in the app yet)` : undefined}
      onMouseDown={keepFocus}
      onClick={press}
    >
      {icon}
      <span class="name">{name}</span>
      <StatusMark status={status} />
    </button>
  );
  if (!close) return tab;
  // タブの中にボタンは入れられないので、重ねて置く。
  return (
    <span class="tab-slot">
      {tab}
      <button type="button" class="close" aria-label={`Close ${name}`} title={`Close ${name}`} onMouseDown={keepFocus} onClick={close}>
        <Icon name="close" />
      </button>
    </span>
  );
}

type TabRowProps = {
  readonly place: TabPlace;
  /** `place` のマシンの端末。 */
  readonly terminals: readonly Terminal[];
  readonly workspace: Workspace;
  readonly go: Go;
  /** 右端に置く「+」。広い画面だけ。 */
  readonly plus: ComponentChildren;
  /** × を押したときに閉じる道（`useCloseTab`）。 */
  readonly closing: CloseTabControl;
};

/**
 * 開いている space のタブ。「+」を置く広い画面では、1 つでも出す。狭い画面では、1 つだけなら出さない。
 *
 * × は、アプリと同じに、見ているタブにだけ出す（アプリの `defaults/mods/tabs/main.js`）。アプリがまだ拾って
 * いない仮のタブには出さない。アプリに閉じてもらう道しかなく、アプリはそのタブをまだ知らないため。
 */
export function TabRow({ place: { machine, space, tab: current }, terminals, workspace, go, plus, closing }: TabRowProps) {
  if (!plus && space.tabs.length < 2) return null;
  return (
    <nav class="tabs" aria-label="Tabs">
      {space.tabs.map((tab) => {
        const lead = leadOf(tab, terminals);
        const viewer = firstViewerOf(tab);
        const isCurrent = tab === current;
        return (
          <Tab
            key={tab.id}
            name={tabName(space, tab, terminals)}
            status={tabStatus(tab, terminals)}
            icon={lead ? <ProgramIcon terminal={lead} /> : viewer && <ViewerIcon viewer={viewer} />}
            isCurrent={isCurrent}
            press={() => go(() => workspace.openTab({ machine, space, tab }))}
            provisional={tab.provisional === true}
            close={isCurrent && tab.provisional !== true ? () => closing.ask({ machine, space, tab }, terminals) : null}
          />
        );
      })}
      {plus}
    </nav>
  );
}

export const nameOfViewed = ({ terminal, address }: Pick<ViewedTerminal, "terminal" | "address">): string =>
  terminal ? shortNameOf(terminal) : address;

type TerminalRowProps = { readonly view: View; readonly workspace: Workspace; readonly go: Go };

/** 狭い画面で、開いているタブの端末とビューアーを替える段。ほかに選ぶものがなければ出さない。mod には、状態の色を付けない。 */
export function TerminalRow({ view, workspace, go }: TerminalRowProps) {
  const current = view.active?.key ?? view.viewer?.key;
  const choices = choicesOf(view);
  if (!choices.some((choice) => (choice.kind === "terminal" ? choice.terminal : choice.viewer).key !== current)) return null;
  return (
    <nav class="tabs terminals" aria-label="Terminals in the tab">
      {choices.map((choice) => {
        if (choice.kind === "viewer") {
          const { key, viewer } = choice.viewer;
          return (
            <Tab
              key={key}
              name={viewerName(viewer)}
              status={null}
              icon={<ViewerIcon viewer={viewer} />}
              isCurrent={key === current}
              press={() => go(() => workspace.chooseViewer(key))}
            />
          );
        }
        const { terminal: viewed } = choice;
        return (
          <Tab
            key={viewed.key}
            name={nameOfViewed(viewed)}
            status={viewed.status}
            icon={<ProgramIcon terminal={viewed.terminal} />}
            isCurrent={viewed.key === current}
            press={() => go(() => workspace.choose(viewed.key))}
          />
        );
      })}
    </nav>
  );
}
