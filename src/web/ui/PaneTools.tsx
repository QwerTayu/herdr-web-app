import { useEffect, useRef, useState } from "preact/hooks";
import type { SplitDirection } from "../maker.ts";
import { Icon } from "./Icon.tsx";

// 見出しの右に並べる、場所の操作。分割・拡大・閉じる。見出しが狭いと、分割と閉じるを「…」のメニューにまとめる
// （style.css の `.pane-tools`）。拡大はいつも見出しに残す。

export type PaneToolsProps = {
  readonly zoomed: boolean;
  /** 並べて見せるものがなければ null。 */
  readonly toggleZoom: (() => void) | null;
  /** アプリに頼めない場所（仮の space、全面にしているとき）なら null。 */
  readonly split: ((direction: SplitDirection) => void) | null;
  /** タブにほかの場所がなければ null。最後の場所は、タブの × で閉じる。 */
  readonly close: (() => void) | null;
};

const SPLITS = [
  { direction: "right", label: "Split right", icon: "splitRight" },
  { direction: "down", label: "Split down", icon: "splitDown" },
] as const;

export function PaneTools({ zoomed, toggleZoom, split, close }: PaneToolsProps) {
  const [menu, setMenu] = useState(false);
  const tools = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!menu) return;
    const away = ({ target }: PointerEvent) => {
      if (!tools.current?.contains(target as Node)) setMenu(false);
    };
    document.addEventListener("pointerdown", away, { capture: true });
    return () => document.removeEventListener("pointerdown", away, { capture: true });
  }, [menu]);

  /** 見出しを押したことにしない。 */
  const press = (act: () => void) => (event: MouseEvent) => {
    event.stopPropagation();
    setMenu(false);
    act();
  };
  return (
    <span class="pane-tools" ref={tools}>
      {split &&
        SPLITS.map(({ direction, label, icon }) => (
          <button key={direction} type="button" class="tool split" aria-label={label} title={label} onClick={press(() => split(direction))}>
            <Icon name={icon} />
          </button>
        ))}
      {toggleZoom && (
        <button
          type="button"
          class="zoom"
          aria-label={zoomed ? "Restore layout" : "Maximize pane"}
          title={zoomed ? "Restore layout" : "Maximize pane"}
          onClick={press(toggleZoom)}
        >
          <Icon name={zoomed ? "unzoom" : "zoom"} />
        </button>
      )}
      {close && (
        <button type="button" class="tool pane-close" aria-label="Close pane" title="Close pane" onClick={press(close)}>
          <Icon name="close" />
        </button>
      )}
      {(split || close) && (
        <button
          type="button"
          class="tool more"
          aria-label="Pane actions"
          aria-haspopup="menu"
          aria-expanded={menu}
          onClick={press(() => setMenu(!menu))}
        >
          <Icon name="more" />
        </button>
      )}
      {menu && (
        <div class="pane-menu" role="menu">
          {split &&
            SPLITS.map(({ direction, label }) => (
              <button key={direction} type="button" role="menuitem" onClick={press(() => split(direction))}>
                {label}
              </button>
            ))}
          {close && (
            <button type="button" role="menuitem" class="danger" onClick={press(close)}>
              Close pane
            </button>
          )}
        </div>
      )}
    </span>
  );
}
