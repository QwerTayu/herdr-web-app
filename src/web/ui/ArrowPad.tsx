import { useEffect, useLayoutEffect, useRef } from "preact/hooks";
import type { BarKeys } from "../bar-keys.ts";
import type { Arrow } from "../keys.ts";
import { Icon, type IconName } from "./Icon.tsx";

const ARROWS = [
  { arrow: "up", label: "Up" },
  { arrow: "left", label: "Left" },
  { arrow: "down", label: "Down" },
  { arrow: "right", label: "Right" },
] as const satisfies readonly { arrow: Arrow & IconName; label: string }[];

type Props = { readonly keys: BarKeys; readonly disabled: boolean; readonly close: () => void };

/** 帯の上に開く矢印。続けて押せるように、端末か、下に隠れる入力欄を触るまで開いておく。 */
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
        <ArrowButton key={arrow} keys={keys} arrow={arrow} label={label} disabled={disabled} />
      ))}
    </div>
  );
}

type ButtonProps = { readonly keys: BarKeys; readonly arrow: Arrow; readonly label: string; readonly disabled: boolean };

/** 押している間、繰り返す矢印。 */
function ArrowButton({ keys, arrow, label, disabled }: ButtonProps) {
  const release = useRef(() => {});
  const touched = useRef(false);
  useEffect(() => {
    // ほかのアプリに移ると、指を離した知らせが届かないことがある。
    const stop = () => release.current();
    addEventListener("blur", stop);
    document.addEventListener("visibilitychange", stop);
    return () => {
      removeEventListener("blur", stop);
      document.removeEventListener("visibilitychange", stop);
      stop();
    };
  }, []);
  return (
    <button
      type="button"
      class={arrow}
      tabIndex={-1}
      disabled={disabled}
      aria-label={label}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        touched.current = true;
        event.currentTarget.setPointerCapture(event.pointerId);
        release.current = keys.hold(arrow);
      }}
      onPointerMove={(event) => {
        const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect();
        const inside = event.clientX >= left && event.clientX <= right && event.clientY >= top && event.clientY <= bottom;
        if (!inside) release.current();
      }}
      onLostPointerCapture={() => release.current()}
      onClick={() => {
        // 指で押した分は、もう送ってある。VoiceOver などは、指の動きなしに押す。
        if (!touched.current) keys.press(arrow);
        touched.current = false;
      }}
    >
      <Icon name={arrow} />
    </button>
  );
}
