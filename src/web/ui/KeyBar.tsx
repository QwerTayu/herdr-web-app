import { useLayoutEffect, useRef, useState } from "preact/hooks";
import type { NamedKey } from "../keys.ts";
import type { Pane } from "../pane.ts";
import { useStore } from "../store.ts";

const KEYS: readonly { readonly key: NamedKey; readonly face: string; readonly label: string }[] = [
  { key: "left", face: "←", label: "左" },
  { key: "down", face: "↓", label: "下" },
  { key: "up", face: "↑", label: "上" },
  { key: "right", face: "→", label: "右" },
];

/** ボタンを押しても端末からフォーカスを移さない。移ると、ソフトキーボードが閉じる。 */
const keepFocus = (event: Event) => event.preventDefault();

/** ソフトキーボードにないキーと、「貼り付け」。 */
export function KeyBar({ pane }: { pane: Pane }) {
  const ctrl = useStore(pane.ctrl);
  const [askingText, setAskingText] = useState(false);

  // iPhone の Safari は、押したその場で読み始めたときだけ、小さな「ペースト」の確認を出す。
  const paste = () => {
    const reading = navigator.clipboard?.readText() ?? Promise.reject(new Error("クリップボードを読めない"));
    reading.then(
      (text) => pane.paste(text),
      () => setAskingText(true),
    );
  };

  if (askingText) return <PasteField pane={pane} close={() => setAskingText(false)} />;
  return (
    <div class="keys" role="toolbar" aria-label="特別なキー" onMouseDown={keepFocus}>
      <button type="button" tabIndex={-1} onClick={() => pane.press("esc")}>
        Esc
      </button>
      <button type="button" tabIndex={-1} onClick={() => pane.press("tab")}>
        Tab
      </button>
      <button type="button" tabIndex={-1} aria-pressed={ctrl} onClick={() => pane.toggleCtrl()}>
        Ctrl
      </button>
      <button type="button" tabIndex={-1} aria-label="Ctrl+C" onClick={() => pane.pressControl("c")}>
        ^C
      </button>
      {KEYS.map(({ key, face, label }) => (
        <button key={key} type="button" tabIndex={-1} aria-label={label} onClick={() => pane.press(key)}>
          {face}
        </button>
      ))}
      <button type="button" tabIndex={-1} class="paste" onClick={paste}>
        貼り付け
      </button>
    </div>
  );
}

/** クリップボードを読ませてもらえなかったときに、ここに貼り付けてもらう。 */
function PasteField({ pane, close }: { pane: Pane; close: () => void }) {
  const field = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => field.current?.focus(), []);
  const send = (text: string) => {
    pane.paste(text);
    close();
    pane.focus();
  };
  return (
    <form
      class="paste-field"
      onSubmit={(event) => {
        event.preventDefault();
        send(field.current?.value ?? "");
      }}
    >
      <textarea
        ref={field}
        rows={2}
        aria-label="端末に送る文字"
        placeholder="ここに貼り付けてください"
        onPaste={(event) => {
          event.preventDefault();
          send(event.clipboardData?.getData("text/plain") ?? "");
        }}
      />
      <button type="submit">送る</button>
      <button type="button" onClick={close}>
        やめる
      </button>
    </form>
  );
}
