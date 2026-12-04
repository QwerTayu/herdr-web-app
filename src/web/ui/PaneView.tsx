import { useLayoutEffect, useRef } from "preact/hooks";
import type { Length, Rect } from "../layout.ts";
import type { Pane } from "../pane.ts";
import { SendingNotice } from "./Files.tsx";
import { PaneNotice } from "./messages.tsx";

const css = ({ share, px }: Length) => `calc(${share * 100}% + ${px}px)`;

/** 見せる場所の中の位置と大きさ。 */
export const placeStyle = ({ left, top, width, height }: Rect) => ({
  left: css(left),
  top: css(top),
  width: css(width),
  height: css(height),
});

type Props = { readonly pane: Pane; readonly rect: Rect; readonly active: Pane | null };

/** 端末 1 つと、その知らせ。 */
export function PaneView({ pane, rect, active }: Props) {
  return (
    <section class="slot" style={placeStyle(rect)} data-pane={pane.id} data-active={pane === active}>
      <div class="pane">
        <div class="body">
          <ScreenArea pane={pane} />
          <div class="notices">
            <PaneNotice pane={pane} />
            <SendingNotice files={pane.files} back={pane} />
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
