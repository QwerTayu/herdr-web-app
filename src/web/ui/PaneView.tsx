import type { ComponentChildren } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";
import { type Length, type Rect, viewerName } from "../layout.ts";
import type { Pane } from "../pane.ts";
import { useStore } from "../store.ts";
import { folderOf } from "../terminals.ts";
import type { Slot, ViewedTerminal } from "../view.ts";
import { SendingNotice } from "./Files.tsx";
import { keepFocus } from "./focus.ts";
import { Icon } from "./Icon.tsx";
import { ProgramIcon, StatusMark } from "./Mark.tsx";
import { DraftNotice, endLabel, PaneNotice } from "./messages.tsx";
import { nameOfViewed } from "./Tabs.tsx";

const css = ({ share, px }: Length, room: number) =>
  px === 0 ? `${share * 100}%` : `calc(${share * 100}% + min(100%, ${room}px) * ${px / room})`;

/** 見せる場所の中の位置と大きさ。 */
const placeStyle = ({ left, top, width, height, room }: Rect) => ({
  left: css(left, room.width),
  top: css(top, room.height),
  width: css(width, room.width),
  height: css(height, room.height),
});

type Props = {
  readonly pane: Pane;
  readonly viewed: ViewedTerminal;
  readonly rect: Rect;
  /** 打つ先。この端末とは限らない。 */
  readonly active: Pane | null;
  /** 端末の見出し。狭い画面では出さない。 */
  readonly head: {
    readonly zoomed: boolean;
    /** 並べて見せるものがなければ null。 */
    readonly toggleZoom: (() => void) | null;
    readonly choose: () => void;
  } | null;
  /** この端末の知らせの下に出すもの。 */
  readonly children: ComponentChildren;
};

/** 端末 1 つと、その知らせ。打つ先には、枠に色を付ける。 */
export function PaneView({ pane, viewed, rect, active, head, children }: Props) {
  const isActive = pane === active;
  return (
    <section class="slot" style={placeStyle(rect)} data-pane={pane.id} data-active={isActive} aria-label={nameOfViewed(viewed)}>
      <div class="pane">
        {head && (
          <header class="head" onMouseDown={keepFocus} onClick={head.choose}>
            <ProgramIcon isAgent={viewed.status !== null} />
            <span class="name">{nameOfViewed(viewed)}</span>
            <small>{viewed.terminal && folderOf(viewed.terminal)}</small>
            <EndLabel pane={pane} />
            <StatusMark status={viewed.status} />
            {head.toggleZoom && (
              <button
                type="button"
                class="zoom"
                aria-label={head.zoomed ? "元の並びに戻す" : "拡大する"}
                onClick={(event) => {
                  event.stopPropagation();
                  head.toggleZoom?.();
                }}
              >
                <Icon name={head.zoomed ? "unzoom" : "zoom"} />
              </button>
            )}
          </header>
        )}
        <div class="body">
          <ScreenArea pane={pane} />
          <div class="notices">
            <PaneNotice pane={pane} isActive={isActive} />
            <SendingNotice files={pane.files} back={active} />
            <DraftNotice pane={pane} back={active} />
            {children}
          </div>
        </div>
      </div>
    </section>
  );
}

function ScreenArea({ pane }: { pane: Pane }) {
  const area = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => (area.current ? pane.mount(area.current) : undefined), [pane]);
  return <div class="screen" ref={area} />;
}

/** プログラムが終わっていれば、その終わり方。 */
export function EndLabel({ pane }: { pane: Pane }) {
  const state = useStore(pane.state);
  return state.kind === "ended" ? <span class="ended">{endLabel(state.reason)}</span> : null;
}

type OtherProps = { readonly content: Exclude<Slot["content"], { kind: "terminal" }>; readonly rect: Rect };

/** 端末ではない場所。mod は、名前だけを見せる。 */
export function OtherPlace({ content, rect }: OtherProps) {
  const isMod = content.kind === "viewer";
  return (
    <section class="slot" style={placeStyle(rect)}>
      <div class="pane">
        <header class="head">
          <span class="name">{isMod ? viewerName(content.viewer.viewer) : "表示できない場所"}</span>
        </header>
        <p class="notice">
          {isMod ? "ここは Herdr アプリの mod です。ブラウザではまだ表示できません。" : "この場所は、ブラウザでは表示できません。"}
        </p>
      </div>
    </section>
  );
}
