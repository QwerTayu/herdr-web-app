import { useLayoutEffect } from "preact/hooks";
import type { BarKeys } from "../bar-keys.ts";
import type { Arrow } from "../keys.ts";
import { HoldKey } from "./HoldKey.tsx";
import { Icon, type IconName } from "./Icon.tsx";

const ARROWS = [
  { arrow: "up", label: "Up" },
  { arrow: "left", label: "Left" },
  { arrow: "down", label: "Down" },
  { arrow: "right", label: "Right" },
] as const satisfies readonly { arrow: Arrow & IconName; label: string }[];

type Props = { readonly keys: BarKeys; readonly disabled: boolean; readonly close: () => void };

/** 帯の上に開く矢印。続けて押せるように、端末か、下に隠れる入力欄を触るまで開いておく。押している間は繰り返す。 */
export function ArrowPad({ keys, disabled, close }: Props) {
  // 開いたらすぐ聞く。useEffect は次の描画のあとに動くので、描画が遅れると、その前に触った指を逃す。
  useLayoutEffect(() => {
    const closeBy = ({ target }: Event) => {
      if (target instanceof Element && target.closest(".stage, .write textarea")) close();
    };
    document.addEventListener("pointerdown", closeBy, { capture: true });
    return () => document.removeEventListener("pointerdown", closeBy, { capture: true });
  }, []);
  return (
    <div class="pad" role="group" aria-label="Arrows">
      {ARROWS.map(({ arrow, label }) => (
        <HoldKey key={arrow} keys={keys} name={arrow} label={label} disabled={disabled} class={arrow}>
          <Icon name={arrow} />
        </HoldKey>
      ))}
    </div>
  );
}
