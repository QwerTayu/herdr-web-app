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

/** ソフトキーボードにないキーと、「貼り付け」。貼り付ける欄の文字が別の端末に残らないように、端末ごとに作り直す。 */
export function KeyBar({ pane }: { pane: Pane }) {
  const ctrl = useStore(pane.ctrl);
  const connected = useStore(pane.state).kind === "open";
  /** 貼り付ける欄に初めに入れておく文字。欄を出していなければ null。 */
  const [draft, setDraft] = useState<string | null>(null);

  // iPhone の Safari は、押したその場で読み始めたときだけ、小さな「ペースト」の確認を出す。
  const paste = () => {
    const { target } = pane;
    const reading = navigator.clipboard?.readText() ?? Promise.reject(new Error("クリップボードを読めない"));
    reading.then(
      (text) => {
        // 確認を待つ間に別の端末に移っていたら、そこには貼り付けない。
        if (pane.target === target && !pane.paste(text)) setDraft(text);
      },
      () => setDraft(""),
    );
  };

  if (draft !== null) return <PasteField pane={pane} connected={connected} draft={draft} close={() => setDraft(null)} />;
  const common = { type: "button", tabIndex: -1, disabled: !connected } as const;
  return (
    <div class="keys" role="toolbar" aria-label="特別なキー" onMouseDown={keepFocus}>
      <button {...common} onClick={() => pane.press("esc")}>
        Esc
      </button>
      <button {...common} onClick={() => pane.press("tab")}>
        Tab
      </button>
      <button {...common} aria-pressed={ctrl} onClick={() => pane.toggleCtrl()}>
        Ctrl
      </button>
      <button {...common} aria-label="Ctrl+C" onClick={() => pane.pressControl("c")}>
        ^C
      </button>
      {KEYS.map(({ key, face, label }) => (
        <button {...common} key={key} aria-label={label} onClick={() => pane.press(key)}>
          {face}
        </button>
      ))}
      <button {...common} class="paste" onClick={paste}>
        貼り付け
      </button>
    </div>
  );
}

type PasteFieldProps = {
  readonly pane: Pane;
  readonly connected: boolean;
  readonly draft: string;
  readonly close: () => void;
};

/** クリップボードを読ませてもらえなかったときに、ここに貼り付けてもらう。送れなかった文字も、ここに残す。 */
function PasteField({ pane, connected, draft, close }: PasteFieldProps) {
  const field = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => field.current?.focus(), []);
  const send = (text: string): boolean => {
    if (!pane.paste(text)) return false;
    close();
    pane.focus();
    return true;
  };
  return (
    <form
      class="paste-field"
      onMouseDown={(event) => event.target !== field.current && keepFocus(event)}
      onSubmit={(event) => {
        event.preventDefault();
        send(field.current?.value ?? "");
      }}
    >
      <textarea
        ref={field}
        rows={2}
        defaultValue={draft}
        aria-label="端末に送る文字"
        placeholder="ここに貼り付けてください"
        onPaste={(event) => {
          // 欄に文字が残っていれば、その続きに入れて、「送る」でまとめて送る。
          const text = event.clipboardData?.getData("text/plain") ?? "";
          if (field.current?.value === "" && send(text)) event.preventDefault();
        }}
      />
      <button type="submit" disabled={!connected}>
        送る
      </button>
      <button type="button" onClick={close}>
        やめる
      </button>
    </form>
  );
}
