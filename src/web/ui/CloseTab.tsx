import type { ComponentChildren } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import type { Terminal } from "../../protocol/index.ts";
import { spaceName } from "../layout.ts";
import type { TabPlace } from "../overview.ts";
import { useStore } from "../store.ts";
import type { Workspace } from "../workspace.ts";
import { keepFocus, trapTab } from "./focus.ts";

// タブの × で閉じる道。space の最後のタブは、閉じると space とその端末も終わるので、先に確かめる。
// Mac のアプリは、その場合に人へ聞く（herdr-app の src/window.rs の `space.close`）。ブラウザからは
// `herdr-app do` で頼むので、アプリは聞けない（人ではないため）。代わりに、ここで聞く。

/** 確かめている最中のタブ。 */
type Closing = {
  readonly machine: string;
  readonly tab: string;
  /** 見せる space の名前。 */
  readonly space: string;
};

export type CloseTabControl = {
  /** × を押した。space の最後のタブなら確かめ、ほかのタブはアプリと同じく、そのまま閉じる。 */
  readonly ask: (place: TabPlace, terminals: readonly Terminal[]) => void;
  /** 画面の終わりに置く。 */
  readonly overlay: ComponentChildren;
};

export function useCloseTab(workspace: Workspace): CloseTabControl {
  const [closing, setClosing] = useState<Closing | null>(null);
  const wide = useStore(workspace.wide);
  /** 開く前にフォーカスがあったもの。閉じたら戻す。 */
  const before = useRef<HTMLElement | null>(null);

  const shut = () => {
    setClosing(null);
    const back = before.current;
    before.current = null;
    // 閉じたタブの × は、もう画面にない。
    if (back?.isConnected) back.focus();
  };

  return {
    ask({ machine, space, tab }, terminals) {
      if (space.tabs.length > 1) return void workspace.maker.closeTab(machine, tab.id);
      before.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setClosing({ machine, tab: tab.id, space: spaceName(space, terminals) });
    },
    overlay: closing && (
      <ConfirmClose
        closing={closing}
        sheet={!wide}
        cancel={shut}
        confirm={() => {
          shut();
          void workspace.maker.closeTab(closing.machine, closing.tab);
        }}
      />
    ),
  };
}

type ConfirmProps = {
  readonly closing: Closing;
  /** 指で使う画面では、下から出るシートにする。 */
  readonly sheet: boolean;
  readonly cancel: () => void;
  readonly confirm: () => void;
};

/** worktree の小窓と同じ作り。開いたらフォーカスは Cancel にあり、Enter では閉じない。 */
function ConfirmClose({ closing, sheet, cancel, confirm }: ConfirmProps) {
  const root = useRef<HTMLDivElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  // 押し間違いで space を消さないように、初めのフォーカスは Cancel。Enter はそこに当たる。
  useLayoutEffect(() => back.current?.focus({ preventScroll: true }), []);

  const keyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      return cancel();
    }
    // ボタンを選んでいなければ、Enter は Cancel と同じ。
    if (event.key === "Enter" && !event.isComposing && !(document.activeElement instanceof HTMLButtonElement)) {
      event.preventDefault();
      return cancel();
    }
    trapTab(root.current, event);
  };

  return (
    <>
      <div class="scrim" onClick={cancel} />
      <div
        ref={root}
        class={sheet ? "dialog sheet" : "dialog"}
        data-action="confirm"
        role="dialog"
        aria-modal="true"
        aria-label="Close the space?"
        tabIndex={-1}
        onKeyDown={keyDown}
      >
        <header>
          <h2>Close the space?</h2>
        </header>
        <p class="muted">This closes {closing.space} and its terminals.</p>
        <div class="actions">
          <button ref={back} type="button" onMouseDown={keepFocus} onClick={cancel}>
            Cancel
          </button>
          <button type="button" class="go" onMouseDown={keepFocus} onClick={confirm}>
            Close
          </button>
        </div>
      </div>
    </>
  );
}
