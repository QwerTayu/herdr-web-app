import type { ComponentChildren } from "preact";
import { useLayoutEffect, useState } from "preact/hooks";
import type { Terminal } from "../../protocol/index.ts";
import type { Machine } from "../machine.ts";
import type { Target } from "../pane.ts";
import { useStore, useWatch } from "../store.ts";
import { folderOf, listed, nameOf, statusOf } from "../terminals.ts";
import { MACHINE_LABEL, MachineNotice } from "./messages.tsx";
import { Reload } from "./Reload.tsx";

type ListProps = {
  readonly machines: readonly Machine[];
  readonly selected: Target | null;
  /** 一覧の上に出す知らせ。 */
  readonly notice: ComponentChildren;
  readonly onSelect: (target: Target) => void;
  /** 一覧の終わりに出すもの。 */
  readonly children?: ComponentChildren;
};

const isBlocked = (terminal: Terminal) => statusOf(terminal)?.word === "blocked";

export function TerminalList({ machines, selected, notice, onSelect, children }: ListProps) {
  useWatch(...machines.map((machine) => machine.terminals));
  const blocked = machines.flatMap((machine) => listed(machine.terminals.get()).filter(isBlocked)).length;
  const [blockedOnly, setBlockedOnly] = useState(false);
  useLayoutEffect(() => {
    if (blocked === 0) setBlockedOnly(false);
  }, [blocked]);

  return (
    <nav class="list" aria-label="端末の一覧">
      <header class="bar">
        <h1>端末</h1>
        {blocked > 0 && (
          <button type="button" class="filter" aria-pressed={blockedOnly} onClick={() => setBlockedOnly(!blockedOnly)}>
            入力待ち {blocked}
          </button>
        )}
      </header>
      {notice}
      <div class="scroll">
        {machines.map((machine) => (
          <MachineGroup
            key={machine.name}
            machine={machine}
            blockedOnly={blockedOnly}
            selected={selected?.machine === machine ? selected.address : null}
            onSelect={(address) => onSelect({ machine, address })}
          />
        ))}
        <Reload />
        {children}
      </div>
    </nav>
  );
}

type GroupProps = {
  readonly machine: Machine;
  readonly blockedOnly: boolean;
  readonly selected: string | null;
  readonly onSelect: (address: string) => void;
};

function MachineGroup({ machine, blockedOnly, selected, onSelect }: GroupProps) {
  const { kind } = useStore(machine.state);
  const all = listed(useStore(machine.terminals));
  const terminals = blockedOnly ? all.filter(isBlocked) : all;
  return (
    <details class="machine" open data-machine={machine.name} data-state={kind}>
      <summary>
        <span class="name">{machine.name}</span>
        <span>{MACHINE_LABEL[kind]}</span>
      </summary>
      <MachineNotice machine={machine} />
      {kind === "online" && all.length === 0 && <p class="notice">動いている端末はありません。</p>}
      <ul>
        {terminals.map((terminal) => (
          <li key={terminal.address}>
            <Row
              terminal={terminal}
              selected={terminal.address === selected}
              onSelect={() => onSelect(terminal.address)}
            />
          </li>
        ))}
      </ul>
    </details>
  );
}

type RowProps = { readonly terminal: Terminal; readonly selected: boolean; readonly onSelect: () => void };

function Row({ terminal, selected, onSelect }: RowProps) {
  const status = statusOf(terminal);
  return (
    <button
      type="button"
      class={`row ${status?.word ?? ""}`}
      data-address={terminal.address}
      aria-current={selected}
      onClick={onSelect}
    >
      <span class="dot" />
      <span class="about">
        <span class="name">{nameOf(terminal)}</span>
        <span class="folder">{folderOf(terminal)}</span>
      </span>
      {status && <span class="status">{status.label}</span>}
    </button>
  );
}
