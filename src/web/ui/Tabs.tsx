import { useLayoutEffect, useRef } from "preact/hooks";
import type { Terminal, Viewer } from "../../protocol/index.ts";
import { type AgentStatus, firstViewerOf, tabName, tabStatus, terminalsOf, viewerName } from "../layout.ts";
import type { TabPlace } from "../overview.ts";
import { shortNameOf } from "../terminals.ts";
import { choicesOf, type View, type ViewedTerminal } from "../view.ts";
import type { Workspace } from "../workspace.ts";
import { keepFocus } from "./focus.ts";
import type { Go } from "./go.ts";
import { ProgramIcon, StatusMark } from "./Mark.tsx";
import { ViewerIcon } from "./ViewerView.tsx";

type TabProps = {
  readonly name: string;
  readonly status: AgentStatus | null;
  /** 端末のないタブでは null。 */
  readonly isAgent: boolean | null;
  /** 端末の代わりに、mod の絵を出す。 */
  readonly viewer?: Viewer | null;
  readonly isCurrent: boolean;
  readonly press: () => void;
};

function Tab({ name, status, isAgent, viewer = null, isCurrent, press }: TabProps) {
  const button = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (isCurrent) button.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [isCurrent, name]);
  return (
    <button type="button" class="tab" ref={button} aria-current={isCurrent} onMouseDown={keepFocus} onClick={press}>
      {isAgent !== null && <ProgramIcon isAgent={isAgent} />}
      {isAgent === null && viewer && <ViewerIcon viewer={viewer} />}
      <span class="name">{name}</span>
      <StatusMark status={status} />
    </button>
  );
}

type TabRowProps = {
  readonly place: TabPlace;
  /** `place` のマシンの端末。 */
  readonly terminals: readonly Terminal[];
  readonly workspace: Workspace;
  readonly go: Go;
};

/** 開いている space のタブ。1 つだけなら出さない。 */
export function TabRow({ place: { machine, space, tab: current }, terminals, workspace, go }: TabRowProps) {
  if (space.tabs.length < 2) return null;
  return (
    <nav class="tabs" aria-label="タブ">
      {space.tabs.map((tab) => {
        const status = tabStatus(tab, terminals);
        return (
          <Tab
            key={tab.id}
            name={tabName(space, tab, terminals)}
            status={status}
            isAgent={terminalsOf(tab).length > 0 ? status !== null : null}
            viewer={firstViewerOf(tab)}
            isCurrent={tab === current}
            press={() => go(() => workspace.openTab({ machine, space, tab }))}
          />
        );
      })}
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
    <nav class="tabs terminals" aria-label="タブの中の端末">
      {choices.map((choice) => {
        if (choice.kind === "viewer") {
          const { key, viewer } = choice.viewer;
          return (
            <Tab
              key={key}
              name={viewerName(viewer)}
              status={null}
              isAgent={null}
              viewer={viewer}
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
            isAgent={viewed.status !== null}
            isCurrent={viewed.key === current}
            press={() => go(() => workspace.choose(viewed.key))}
          />
        );
      })}
    </nav>
  );
}
