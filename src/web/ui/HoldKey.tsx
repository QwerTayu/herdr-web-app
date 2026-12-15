import type { ComponentChildren } from "preact";
import { useEffect, useRef } from "preact/hooks";
import type { BarKeys } from "../bar-keys.ts";
import type { NamedKey } from "../keys.ts";

type Props = {
  readonly keys: BarKeys;
  readonly name: NamedKey;
  /** 読み上げる名前。 */
  readonly label: string;
  readonly disabled: boolean;
  readonly class?: string;
  readonly children: ComponentChildren;
};

/** 押している間、繰り返すキー。 */
export function HoldKey({ keys, name, label, disabled, class: className, children }: Props) {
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
      class={className}
      tabIndex={-1}
      disabled={disabled}
      aria-label={label}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        touched.current = true;
        event.currentTarget.setPointerCapture(event.pointerId);
        release.current = keys.hold(name);
      }}
      onPointerMove={(event) => {
        const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect();
        const inside = event.clientX >= left && event.clientX <= right && event.clientY >= top && event.clientY <= bottom;
        if (!inside) release.current();
      }}
      onLostPointerCapture={() => release.current()}
      onClick={() => {
        // 指で押した分は、もう送ってある。VoiceOver などは、指の動きなしに押す。
        if (!touched.current) keys.press(name);
        touched.current = false;
      }}
    >
      {children}
    </button>
  );
}
