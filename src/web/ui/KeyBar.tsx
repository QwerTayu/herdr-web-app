import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { readClipboard } from "../clipboard.ts";
import { finishComposing } from "../composition.ts";
import type { Pane } from "../pane.ts";
import { useStore } from "../store.ts";
import { ArrowPad } from "./ArrowPad.tsx";
import { takeEdgeTouch } from "./edge-touch.ts";
import { useFilePicker } from "./Files.tsx";
import { keepFocus } from "./focus.ts";
import { Icon } from "./Icon.tsx";
import { WriteField } from "./WriteField.tsx";

/** 「貼り付け」で何もできなかったことを、これだけ見せる。 */
const HINT_MS = 8_000;

/** ソフトキーボードにないキーと、長い文を書く入力欄と、ファイルを選ぶところ。 */
export function KeyBar({ pane }: { pane: Pane }) {
  const state = useStore(pane.state);
  const terminal = state.kind === "empty" ? null : `${state.target.machine.name}/${state.target.address}`;
  const files = useFilePicker(pane);
  return (
    <>
      <TerminalKeys key={terminal} pane={pane} pickFiles={files.open} />
      {files.field}
    </>
  );
}

type TerminalKeysProps = { readonly pane: Pane; readonly pickFiles: (button: Element) => void };

/** 端末ごとに作り直す。 */
function TerminalKeys({ pane, pickFiles }: TerminalKeysProps) {
  const { keys, drafts } = pane;
  const { ctrl, alt } = useStore(keys.modifiers);
  const offline = useStore(pane.state).kind !== "open";
  const writing = useStore(drafts.shown);
  const typing = useTyping();
  const [arrows, setArrows] = useState(false);
  const [page, setPage] = useState(0);
  const [nothingToPaste, setNothingToPaste] = useState(false);
  const pages = useRef<HTMLDivElement>(null);
  const write = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);

  const openField = () => {
    // iPhone の Safari は、押したその場でフォーカスしないと、ソフトキーボードを出さない。描き直しを待たずに見せる。
    if (write.current) write.current.hidden = false;
    field.current?.focus();
    drafts.shown.set(true);
  };

  const closeField = async () => {
    // 先にフォーカスを移さないと、欄と一緒にソフトキーボードも消える。
    if (typing && document.activeElement === field.current) {
      await finishComposing(field.current, () => pane.focus());
      pane.focus();
    }
    drafts.shown.set(false);
  };

  const toggleKeyboard = () => {
    // キーボードがなくても、欄がフォーカスされたままのことがある。そのままフォーカスしても、何も起きない。
    if (isTextArea(document.activeElement)) document.activeElement.blur();
    if (typing) return;
    if (writing) field.current?.focus();
    else pane.focus();
  };

  // 次にどこかを触るまで見せる。
  useEffect(() => {
    if (!nothingToPaste) return;
    const clear = () => setNothingToPaste(false);
    const timer = setTimeout(clear, HINT_MS);
    document.addEventListener("pointerdown", clear, { capture: true });
    return () => {
      clearTimeout(timer);
      document.removeEventListener("pointerdown", clear, { capture: true });
    };
  }, [nothingToPaste]);

  const paste = () => {
    const { target } = pane;
    const putInField = (text: string) => {
      if (!target || !field.current) return;
      drafts.write(target, drafts.read(target) + text);
      field.current.value = drafts.read(target);
      openField();
    };
    readClipboard().then(
      (clip) => {
        if (clip.kind === "image") return pane.files.send([{ file: clip.file, isFolder: false }], target);
        // 確認を待つ間に別の端末に移っていたら、そこには貼り付けない。
        if (pane.target !== target) return;
        if (clip.kind === "neither") setNothingToPaste(true);
        else if (!pane.paste(clip.text)) putInField(clip.text);
      },
      () => pane.target === target && putInField(""),
    );
  };

  return (
    <>
      <div class="write" ref={write} hidden={!writing} onMouseDown={(event) => event.target !== field.current && keepFocus(event)}>
        <WriteField pane={pane} field={field} offline={offline} onFocus={() => setArrows(false)} />
      </div>
      <div
        class="keys"
        role="toolbar"
        aria-label="特別なキー"
        onMouseDown={keepFocus}
        onContextMenu={keepFocus}
        onTouchStart={(event) => pages.current && takeEdgeTouch(event, pages.current)}
      >
        <div class="flip">
          <div
            class="pages"
            ref={pages}
            onScroll={({ currentTarget }) => setPage(Math.round(currentTarget.scrollLeft / currentTarget.clientWidth))}
          >
            <div class="page">
              <Key label="Esc" disabled={offline} press={() => keys.press("esc")} />
              <Key label="Ctrl" disabled={offline} aria-pressed={ctrl} press={() => keys.toggle("ctrl")} />
              <Key label="Ctrl+C" face="^C" disabled={offline} press={() => keys.pressControl("c")} />
              <Key label="Tab" disabled={offline} press={() => keys.press("tab")} />
              <Key label="Shift+Tab" face={<ShiftTab />} disabled={offline} press={() => keys.press("backtab")} />
              <Key label="矢印" face={<Icon name="arrows" />} aria-expanded={arrows} press={() => setArrows(!arrows)} />
            </div>
            <div class="page">
              <Key label="貼り付け" face="貼付" disabled={offline} press={paste} />
              <Key label="ファイル" face={<Icon name="file" />} disabled={offline} press={pickFiles} />
              <Key label="Alt" disabled={offline} aria-pressed={alt} press={() => keys.toggle("alt")} />
              <Key label="Ctrl+D" face="^D" disabled={offline} press={() => keys.pressControl("d")} />
              <Key label="PageUp" face="PgUp" disabled={offline} press={() => keys.press("pageUp")} />
              <Key label="PageDown" face="PgDn" disabled={offline} press={() => keys.press("pageDown")} />
            </div>
          </div>
          <div class="dots" aria-hidden="true">
            {/* めくって見えなくなった Ctrl と Alt も、押してあることがわかるようにする。 */}
            {[ctrl, alt].map((held, index) => (
              <i key={index} data-current={index === page} data-held={held} />
            ))}
          </div>
          {arrows && <ArrowPad keys={keys} disabled={offline} close={() => setArrows(false)} />}
        </div>
        <div class="hint" role="status">
          {nothingToPaste && <p>クリップボードに文字がありません。画像は、隣の「ファイル」から送ってください。</p>}
        </div>
        <div class="fixed">
          <Key label="Enter" face={<Icon name="enter" />} disabled={offline} press={() => keys.press("enter")} />
          <Key
            label="キーボード"
            face={<Icon name={typing ? "hideKeyboard" : "keyboard"} />}
            aria-pressed={typing}
            press={toggleKeyboard}
          />
          <Key label="入力欄" face={<Icon name="write" />} aria-expanded={writing} press={writing ? closeField : openField} />
        </div>
      </div>
    </>
  );
}

type KeyProps = {
  /** 読み上げる名前。 */
  readonly label: string;
  /** ボタンに見えるもの。なければ名前と同じ。 */
  readonly face?: ComponentChildren;
  readonly press: (button: Element) => void;
  readonly disabled?: boolean;
  readonly "aria-pressed"?: boolean;
  readonly "aria-expanded"?: boolean;
};

function Key({ label, face = label, press, ...state }: KeyProps) {
  return (
    <button type="button" tabIndex={-1} aria-label={label} onClick={({ currentTarget }) => press(currentTarget)} {...state}>
      {face}
    </button>
  );
}

/** 「⇧」の文字は、フォントによって細く、薄く見える。 */
const ShiftTab = () => (
  <span class="shift">
    <Icon name="shift" />
    Tab
  </span>
);

const isTextArea = (target: EventTarget | null) => target instanceof HTMLTextAreaElement;

/**
 * 端末か入力欄に打てるか。指で使う端末では、その間、ソフトキーボードが出ている。
 * iPhone の Safari は、ファイルを選ぶメニューを出している間、`document.activeElement` も `focusout` もそのままで、
 * `blur` だけを知らせてキーボードをしまう。
 */
function useTyping(): boolean {
  const [typing, setTyping] = useState(() => isTextArea(document.activeElement));
  useEffect(() => {
    const enter = ({ target }: FocusEvent) => setTyping(isTextArea(target));
    const leave = ({ relatedTarget }: FocusEvent) => setTyping(isTextArea(relatedTarget));
    document.addEventListener("focus", enter, { capture: true });
    document.addEventListener("blur", leave, { capture: true });
    return () => {
      document.removeEventListener("focus", enter, { capture: true });
      document.removeEventListener("blur", leave, { capture: true });
    };
  }, []);
  return typing;
}
