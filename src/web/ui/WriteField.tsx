import { useState } from "preact/hooks";
import { pastedFiles } from "../clipboard.ts";
import { finishComposing } from "../composition.ts";
import type { Pane } from "../pane.ts";

type Props = {
  readonly pane: Pane;
  readonly field: { current: HTMLTextAreaElement | null };
  readonly offline: boolean;
  readonly onFocus: () => void;
};

/** 長い文を、ほかのアプリと同じように書いてから送るところ。端末ごとに作り直す。 */
export function WriteField({ pane, field, offline, onFocus }: Props) {
  // 初めの端末を覚えておく。端末を移る途中で届いた文字を、移った先のものにしない。
  const [target] = useState(pane.target);
  const [draft] = useState(target ? pane.drafts.read(target) : "");

  const send = async () => {
    const area = field.current;
    const focused = document.activeElement === area;
    await finishComposing(area, () => pane.focus());
    // 待つ間に別の端末に移っていたら、この欄はもうない。
    if (!area || field.current !== area) return;
    if (pane.sendDraft()) area.value = "";
    if (focused && document.activeElement !== area) area.focus();
  };

  return (
    <>
      <textarea
        ref={field}
        rows={3}
        defaultValue={draft}
        aria-label="端末に送る文"
        placeholder="ここに書いて、まとめて送る"
        onFocus={onFocus}
        onInput={({ currentTarget }) => target && pane.drafts.write(target, currentTarget.value)}
        onPaste={(event) => {
          // ファイルは、欄に入らない。端末に貼り付けたときと同じに送る。
          const files = event.clipboardData ? pastedFiles(event.clipboardData) : [];
          if (files.length === 0) return;
          event.preventDefault();
          pane.files.send(files, pane.target);
        }}
        onKeyDown={(event) => {
          // 変換中のキーは IME のもの。Safari は、変換を終わらせたキーを、変換のあとに番号 229 で知らせる。
          if (event.isComposing || event.keyCode === 229) return;
          if (event.key === "Escape") pane.focus();
          else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) send();
          else return;
          event.preventDefault();
        }}
      />
      <button type="button" disabled={offline} onClick={send}>
        送る
      </button>
    </>
  );
}
