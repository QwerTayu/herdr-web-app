import type { ComponentChildren } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";
import type { Terminal } from "../../protocol/index.ts";
import { type AgentStatus, leadOf, tabName, tabStatus } from "../layout.ts";
import type { TabPlace } from "../overview.ts";
import { shortNameOf } from "../terminals.ts";
import type { View, ViewedTerminal } from "../view.ts";
import type { Workspace } from "../workspace.ts";
import { keepFocus } from "./focus.ts";
import type { Go } from "./go.ts";
import { ProgramIcon, StatusMark } from "./Mark.tsx";

type TabProps = {
  readonly name: string;
  readonly status: AgentStatus | null;
  /** プログラムの絵。 */
  readonly icon: ComponentChildren;
  readonly isCurrent: boolean;
  readonly press: () => void;
  /** アプリがまだ並びに入れていない、仮のタブ。 */
  readonly provisional?: boolean;
};

function Tab({ name, status, icon, isCurrent, press, provisional = false }: TabProps) {
  const button = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (isCurrent) button.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [isCurrent, name]);
  return (
    <button
      type="button"
      class="tab"
      ref={button}
      aria-current={isCurrent}
      data-provisional={provisional || undefined}
      title={provisional ? `${name}（アプリにはまだ出ていません）` : undefined}
      onMouseDown={keepFocus}
      onClick={press}
    >
      {icon}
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
  /** 右端に置く「+」。広い画面だけ。 */
  readonly plus: ComponentChildren;
};

/** 開いている space のタブ。「+」を置く広い画面では、1 つでも出す。狭い画面では、1 つだけなら出さない。 */
export function TabRow({ place: { machine, space, tab: current }, terminals, workspace, go, plus }: TabRowProps) {
  if (!plus && space.tabs.length < 2) return null;
  return (
    <nav class="tabs" aria-label="タブ">
      {space.tabs.map((tab) => {
        const lead = leadOf(tab, terminals);
        return (
          <Tab
            key={tab.id}
            name={tabName(space, tab, terminals)}
            status={tabStatus(tab, terminals)}
            icon={lead && <ProgramIcon terminal={lead} />}
            isCurrent={tab === current}
            press={() => go(() => workspace.openTab({ machine, space, tab }))}
            provisional={tab.provisional === true}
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

/** 狭い画面で、開いているタブの端末を替える段。ほかに選ぶものがなければ出さない。 */
export function TerminalRow({ view: { terminals, active }, workspace, go }: TerminalRowProps) {
  if (!terminals.some(({ key }) => key !== active?.key)) return null;
  return (
    <nav class="tabs terminals" aria-label="タブの中の端末">
      {terminals.map((viewed) => (
        <Tab
          key={viewed.key}
          name={nameOfViewed(viewed)}
          status={viewed.status}
          icon={<ProgramIcon terminal={viewed.terminal} />}
          isCurrent={viewed.key === active?.key}
          press={() => go(() => workspace.choose(viewed.key))}
        />
      ))}
    </nav>
  );
}
