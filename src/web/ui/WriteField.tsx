import type { ComponentChildren } from "preact";
import { useLayoutEffect, useState } from "preact/hooks";
import { pastedFiles } from "../clipboard.ts";
import type { Pane } from "../pane.ts";
import { useStore } from "../store.ts";
import { keepFocus } from "./focus.ts";
import { Icon } from "./Icon.tsx";

type Props = {
  readonly pane: Pane;
  readonly field: { current: HTMLTextAreaElement | null };
  readonly offline: boolean;
  readonly onFocus: () => void;
  readonly send: () => void;
  readonly paste: () => void;
  /** 端末に打つほうに戻る。 */
  readonly leave: () => void;
  /** 伸びた欄の、すぐ上に重ねるもの。 */
  readonly children: ComponentChildren;
};

/** 長い文を、ほかのアプリと同じように書いてから、端末に入れるところ。端末ごとに作り直す。 */
export function WriteField({ pane, field, offline, onFocus, send, paste, leave, children }: Props) {
  const [draft] = useState(pane.draft);
  const [empty, setEmpty] = useState(draft === "");
  const uncertain = useStore(pane.drafts.uncertain).get(pane.key);
  // 届いたかどうかわからない文が、空いていた欄に戻った。欄を作り直すと、ソフトキーボードが閉じる。
  useLayoutEffect(() => {
    if (!uncertain?.returned || !field.current) return;
    field.current.value = pane.draft;
    setEmpty(field.current.value === "");
  }, [uncertain]);
  return (
    <div class="card" role="group" aria-label="Input" onMouseDown={(event) => event.target !== field.current && keepFocus(event)}>
      <textarea
        ref={field}
        rows={1}
        defaultValue={draft}
        aria-label="Text to send to the terminal"
        placeholder="Message or command"
        autocapitalize="off"
        // 小文字の autocorrect は、Preact が真偽値のプロパティに入れるので、"off" が "on" になる。
        autoCorrect="off"
        spellcheck={false}
        onFocus={onFocus}
        onInput={({ currentTarget: { value } }) => {
          pane.draft = value;
          setEmpty(value === "");
        }}
        onPaste={(event) => {
          // ファイルは、欄に入らない。端末に貼り付けたときと同じに送る。
          const files = event.clipboardData ? pastedFiles(event.clipboardData) : [];
          if (files.length === 0) return;
          event.preventDefault();
          pane.files.send(files);
        }}
        onKeyDown={(event) => {
          // 変換中のキーは IME のもの。Safari は、変換を終わらせたキーを、変換のあとに番号 229 で知らせる。
          if (event.isComposing || event.keyCode === 229) return;
          const sends = event.key === "Enter" && (event.metaKey || event.ctrlKey);
          if (!sends && event.key !== "Escape") return;
          event.preventDefault();
          if (event.key === "Escape") leave();
          // 押したままで繰り返すと、入れた次の 1 回が Enter になる。
          else if (!event.repeat && !offline) send();
        }}
      />
      <button type="button" class="paste" aria-label="Paste into input" onClick={paste}>
        <Icon name="paste" />
      </button>
      <button type="button" class="enter" aria-label={empty ? "Enter" : "Send to terminal"} disabled={offline} onClick={send}>
        <Icon name="enter" />
      </button>
      {children}
    </div>
  );
}
