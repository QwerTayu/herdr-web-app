import { useState } from "preact/hooks";
import type { Tab } from "../../protocol/index.ts";
import { type Divider, placeDividers } from "../layout.ts";
import { splitSizes } from "../split-sizes.ts";
import { keepFocus } from "./focus.ts";
import { lengthCss, lengthPx } from "./PaneView.tsx";

// 並べた場所の間の境界線。ドラッグすると、その 2 つの比を変える。比はこのブラウザだけに覚え（split-sizes.ts）、
// アプリの並びは変えない。ドラッグの間は線だけを動かし、離したときに 1 度だけ場所の大きさを変える。
// 大きさを変えるたびに端末の大きさも変わるので、動かしている間に何度も変えない。ダブルクリックでアプリの比に戻す。

/** どちらの場所にも残す長さ。見出しと数行が見える。 */
const LEAST_PX = 120;
/** 矢印のキー 1 回で動かす、2 つを合わせた長さに対する割合。 */
const STEP = 0.05;

export function Dividers({ machine, tab }: { readonly machine: string; readonly tab: Tab }) {
  return (
    <>
      {placeDividers(tab).map((divider) => (
        <DividerView key={`${divider.split}:${divider.index}`} machine={machine} divider={divider} />
      ))}
    </>
  );
}

/** 動かしている間の、線の場所（見せる場所の端からの px）と、左か上の子の割合。 */
type Dragging = { readonly at: number; readonly share: number };

function DividerView({ machine, divider }: { readonly machine: string; readonly divider: Divider }) {
  const [dragging, setDragging] = useState<Dragging | null>(null);
  const { kind, rect, split, children, weights, index } = divider;
  const isRow = kind === "row";
  const room = isRow ? rect.room.width : rect.room.height;
  const pair = (weights[index] ?? 1) + (weights[index + 1] ?? 1);
  const share = (weights[index] ?? 1) / pair;

  /** 左か上の子を `share` にする。 */
  const commit = (share: number) => {
    const next = [...weights];
    next[index] = pair * share;
    next[index + 1] = pair * (1 - share);
    splitSizes.set(machine, split, children, next);
  };

  /** 見せる場所の、この向きの始まりと長さ。 */
  const measure = (node: Element) => {
    const slots = (node.closest(".slots") ?? node).getBoundingClientRect();
    return isRow ? { origin: slots.left, whole: slots.width } : { origin: slots.top, whole: slots.height };
  };

  const down = (event: PointerEvent) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const node = event.currentTarget as HTMLElement;
    node.setPointerCapture(event.pointerId);
    const { origin, whole } = measure(node);
    const from = lengthPx(divider.from, room, whole);
    const to = lengthPx(divider.to, room, whole);
    // 2 つがどちらも LEAST_PX より狭ければ、真ん中から動かさない。
    const low = Math.min(from + LEAST_PX, (from + to) / 2);
    const high = Math.max(to - LEAST_PX, (from + to) / 2);
    let last: Dragging | null = null;
    const move = (moved: PointerEvent) => {
      const at = Math.min(high, Math.max(low, (isRow ? moved.clientX : moved.clientY) - origin));
      last = { at, share: (at - from) / (to - from) };
      setDragging(last);
    };
    const up = () => {
      node.removeEventListener("pointermove", move);
      node.removeEventListener("pointerup", up);
      node.removeEventListener("pointercancel", cancel);
      setDragging(null);
      if (last) commit(last.share);
    };
    const cancel = () => {
      last = null;
      up();
    };
    node.addEventListener("pointermove", move);
    node.addEventListener("pointerup", up);
    node.addEventListener("pointercancel", cancel);
  };

  const press = (event: KeyboardEvent) => {
    const back = isRow ? "ArrowLeft" : "ArrowUp";
    const forth = isRow ? "ArrowRight" : "ArrowDown";
    if (event.key !== back && event.key !== forth) return;
    event.preventDefault();
    commit(Math.min(0.9, Math.max(0.1, share + (event.key === forth ? STEP : -STEP))));
  };

  const along = dragging ? `${dragging.at}px` : lengthCss(divider.at, room);
  const style = isRow
    ? { left: along, top: lengthCss(rect.top, rect.room.height), height: lengthCss(rect.height, rect.room.height) }
    : { top: along, left: lengthCss(rect.left, rect.room.width), width: lengthCss(rect.width, rect.room.width) };
  const percent = Math.round((dragging?.share ?? share) * 100);
  return (
    <div
      class="divider"
      data-kind={kind}
      data-dragging={dragging !== null}
      style={style}
      role="separator"
      aria-orientation={isRow ? "vertical" : "horizontal"}
      aria-label="Resize panes"
      aria-valuenow={percent}
      aria-valuemin={0}
      aria-valuemax={100}
      tabIndex={0}
      title="Drag to resize. Double-click to reset."
      onMouseDown={keepFocus}
      onPointerDown={down}
      onKeyDown={press}
      onDblClick={() => splitSizes.forget(machine, split)}
    >
      {dragging && (
        <span class="divider-ratio">
          {percent} : {100 - percent}
        </span>
      )}
    </div>
  );
}
