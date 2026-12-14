import { useState } from "preact/hooks";
import type { Rect } from "../layout.ts";
import { PANEL_KINDS, PANEL_LABELS, PANEL_WIDTH, type PanelKind, sidePanels } from "../side-panels.ts";
import type { ViewedViewer } from "../view.ts";
import type { ViewerModel } from "../viewers.ts";
import { keepFocus } from "./focus.ts";
import { Icon } from "./Icon.tsx";
import { VIEWER_ICONS, ViewerView } from "./ViewerView.tsx";

// タブの段の右端の Files・Changes・Graph と、押すと端末の右に出るパネル。見た目はアプリの tabs-qt と同じ
// （モックの案 A。2026-12-11 にユーザーが決めた）。開いたものと幅は、このブラウザだけに覚える（side-panels.ts）。

/** 端末の側に残す幅（px）。パネルを広げても、端末の見出しと数行は見える。 */
const LEAST_STAGE_PX = 240;

type ButtonsProps = {
  /** 開いているもの。 */
  readonly open: PanelKind | null;
  readonly toggle: (kind: PanelKind) => void;
};

/** タブの段の右端に置く。タブと一緒に横へ流れないよう、段の外に置く。 */
export function PanelButtons({ open, toggle }: ButtonsProps) {
  return (
    <div class="panel-buttons" role="group" aria-label="Panels">
      {PANEL_KINDS.map((kind) => (
        <button
          key={kind}
          type="button"
          class="panel-button"
          aria-pressed={open === kind}
          title={PANEL_LABELS[kind]}
          onMouseDown={keepFocus}
          onClick={() => toggle(kind)}
        >
          {/* ViewerIcon は使わない。その `.viewer` は、ビューアーの場所を指すのに使っている。 */}
          <span class="program">
            <Icon name={VIEWER_ICONS[kind]} />
          </span>
          <span class="name">{PANEL_LABELS[kind]}</span>
        </button>
      ))}
    </div>
  );
}

/** 狭い画面の上の段に置く、シートを開け閉めするボタン。 */
export function SheetButton({ open, toggle }: { readonly open: boolean; readonly toggle: () => void }) {
  return (
    <button type="button" class="sheet-button" aria-label="Panels" title="Panels" aria-pressed={open} onMouseDown={keepFocus} onClick={toggle}>
      <Icon name="panel" />
    </button>
  );
}

type SheetProps = {
  readonly viewed: ViewedViewer;
  readonly model: ViewerModel | null;
  readonly show: (kind: PanelKind) => void;
  readonly close: () => void;
};

/** 狭い画面で、端末の上に全面で出すパネル。上で Files・Changes・Graph を替え、Done で端末に戻る。 */
export function PanelSheet({ viewed, model, show, close }: SheetProps) {
  return (
    <section class="panel-sheet" aria-label="Panels">
      <div class="sheet-head">
        <div class="sheet-kinds" role="group" aria-label="Panels">
          {PANEL_KINDS.map((kind) => (
            <button
              key={kind}
              type="button"
              class="panel-button"
              aria-pressed={viewed.viewer.kind === kind}
              onMouseDown={keepFocus}
              onClick={() => show(kind)}
            >
              <span class="name">{PANEL_LABELS[kind]}</span>
            </button>
          ))}
        </div>
        <button type="button" class="sheet-done" onMouseDown={keepFocus} onClick={close}>
          Done
        </button>
      </div>
      <div class="sheet-body">
        {/* シートが端末を覆う間は、シートを打つ先にする。端末にフォーカスが残ると、ソフトキーボードが出たままになり、打った文字が隠れた端末に届く。 */}
        {/* 作り直すのは中身だけ。シートごと作り直すと、下から出てくる動きが替えるたびに走り、押しているボタンが指の下から動く。 */}
        <ViewerView key={viewed.key} viewed={viewed} rect={FILL} model={model} isTarget head={null} choose={() => {}} />
      </div>
    </section>
  );
}

const WHOLE = { share: 1, px: 0 };
const START = { share: 0, px: 0 };
const FILL: Rect = { left: START, top: START, width: WHOLE, height: WHOLE, room: { width: 0, height: 0 } };

type PanelProps = {
  readonly viewed: ViewedViewer;
  readonly model: ViewerModel | null;
  readonly width: number;
  readonly close: () => void;
};

/** 端末の右のパネル。左の境界線をドラッグして幅を変える。 */
export function SidePanel({ viewed, model, width, close }: PanelProps) {
  /** 動かしている間の幅と、押したときに画面に出ていた幅（狭い画面では、覚えた幅より狭い）。 */
  const [dragging, setDragging] = useState<{ readonly width: number; readonly from: number } | null>(null);

  const down = (event: PointerEvent) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const node = event.currentTarget as HTMLElement;
    node.setPointerCapture(event.pointerId);
    const stage = (node.closest(".stage") ?? node).getBoundingClientRect();
    /** パネルの右端。`.stage` の端からは、少し空けて置いてある。 */
    const shown = (node.closest(".side-panel") ?? node).getBoundingClientRect();
    const { right } = shown;
    const most = Math.max(PANEL_WIDTH.least, stage.width - LEAST_STAGE_PX);
    let last: number | null = null;
    const move = (moved: PointerEvent) => {
      last = Math.min(most, Math.max(PANEL_WIDTH.least, right - moved.clientX));
      setDragging({ width: last, from: shown.width });
    };
    const up = () => {
      node.removeEventListener("pointermove", move);
      node.removeEventListener("pointerup", up);
      node.removeEventListener("pointercancel", cancel);
      setDragging(null);
      // 端末の大きさが変わるので、離したときに 1 度だけ変える。
      if (last !== null) sidePanels.setWidth(last);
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
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    sidePanels.setWidth(width + (event.key === "ArrowLeft" ? 40 : -40));
  };

  return (
    <aside class="side-panel" aria-label={PANEL_LABELS[viewed.viewer.kind as PanelKind]}>
      <div
        class="divider"
        data-kind="row"
        data-dragging={dragging !== null}
        style={dragging === null ? undefined : { left: `${dragging.from - dragging.width}px` }}
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize panel"
        aria-valuenow={dragging?.width ?? width}
        tabIndex={0}
        title="Drag to resize"
        onMouseDown={keepFocus}
        onPointerDown={down}
        onKeyDown={press}
      />
      <ViewerView viewed={viewed} rect={FILL} model={model} isTarget={false} head={{ zoomed: false, toggleZoom: null, split: null, close }} choose={() => {}} />
    </aside>
  );
}
