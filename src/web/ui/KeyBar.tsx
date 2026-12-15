import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { readClipboard } from "../clipboard.ts";
import { finishComposing } from "../composition.ts";
import type { Pane } from "../pane.ts";
import { useStore } from "../store.ts";
import type { ViewerModel } from "../viewers.ts";
import { ArrowPad } from "./ArrowPad.tsx";
import { takeEdgeTouch } from "./edge-touch.ts";
import { useFilePicker } from "./Files.tsx";
import { isTyping, keepFocus } from "./focus.ts";
import { HoldKey } from "./HoldKey.tsx";
import { Icon } from "./Icon.tsx";
import { ViewerKeys } from "./ViewerView.tsx";
import { WriteField } from "./WriteField.tsx";

/** 「貼り付け」で何もできなかったわけを、これだけ見せる。 */
const HINT_MS = 8_000;
const NOTHING_TO_PASTE = "The clipboard has no text. To send an image, use Files on the right.";
const NOT_PASTED = "Not pasted because the connection dropped. Press again.";

type KeyBarProps = {
  readonly pane: Pane | null;
  /** 打つ先がビューアーなら、ブラウザで描ける種類のときの、その中身。 */
  readonly viewer: ViewerModel | null;
  /** そのビューアーの見分け。別のビューアーに替わったら、帯も作り直す。 */
  readonly viewerKey: string | null;
};

/** ソフトキーボードにないキーと、入力欄と、ファイルを選ぶところ。打つ先がビューアーなら、その操作。 */
export function KeyBar({ pane, viewer, viewerKey }: KeyBarProps) {
  const files = useFilePicker();
  return (
    <>
      {/* 打つ先がない間も、場所を取っておく。 */}
      {pane ? (
        <TerminalKeys key={pane.id} pane={pane} pickFiles={(button) => files.open(button, pane)} />
      ) : viewer ? (
        <ViewerKeys key={viewerKey ?? undefined} model={viewer} />
      ) : (
        <div class="keys" />
      )}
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
  const [hint, setHint] = useState<string | null>(null);
  const pages = useRef<HTMLDivElement>(null);
  const write = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);

  const openField = () => {
    // iPhone の Safari は、押したその場でフォーカスしないと、ソフトキーボードを出さない。描き直しを待たずに見せる。
    if (write.current) write.current.hidden = false;
    field.current?.focus();
    drafts.shown.set(true);
  };

  /** 入力欄を閉じて、端末に打つほうに戻る。 */
  const closeField = async () => {
    // 先にフォーカスを移さないと、欄と一緒にソフトキーボードも消える。
    await finishComposing(field.current, () => pane.focus(true));
    pane.focus(true);
    drafts.shown.set(false);
  };

  /** 変換中の文字を決めてから、入力欄の中身を変える。フォーカスは変えない。 */
  const editField = async (edit: (area: HTMLTextAreaElement) => void) => {
    const area = field.current;
    const focused = document.activeElement === area;
    await finishComposing(area, () => pane.focus());
    // 待つ間に別の端末に移っていたら、この欄はもうない。
    if (!area || field.current !== area) return;
    edit(area);
    area.dispatchEvent(new Event("input"));
    if (focused && document.activeElement !== area) area.focus();
  };
  const insert = (text: string) =>
    editField((area) => area.setRangeText(text, area.selectionStart, area.selectionEnd, "end"));

  /** 文があれば、端末に入れるだけ。なければ Enter なので、同じボタンを 2 度押すと、入れて動かせる。 */
  const send = () =>
    editField((area) => {
      if (area.value === "") keys.press("enter");
      else if (pane.sendDraft()) area.value = "";
    });

  /** 端末か入力欄か、今打っているほうのボタンをもう 1 度押した。ソフトキーボードだけを、しまうか出す。 */
  const toggleFocus = (focus: () => void) => {
    // キーボードがなくても、欄がフォーカスされたままのことがある。そのままフォーカスしても、何も起きない。
    if (isTextArea(document.activeElement)) document.activeElement.blur();
    if (!typing) focus();
  };

  // 端末を触ると、端末に打つほうに戻る。並べた別の端末を触って作り直したときも、続けて届く click を受ける。
  useLayoutEffect(() => {
    if (!writing) return;
    const touched = ({ target }: Event) => {
      if (target instanceof Element && target.closest(".xterm")) void closeField();
    };
    document.addEventListener("click", touched);
    return () => document.removeEventListener("click", touched);
  }, [writing]);

  // 次にどこかを触るか、打つまで見せる。
  useEffect(() => {
    if (!hint) return;
    const clear = () => setHint(null);
    const timer = setTimeout(clear, HINT_MS);
    for (const event of ["pointerdown", "input"]) document.addEventListener(event, clear, { capture: true });
    return () => {
      clearTimeout(timer);
      for (const event of ["pointerdown", "input"]) document.removeEventListener(event, clear, { capture: true });
    };
  }, [hint]);

  /** 押したその場でクリップボードを読み、文字なら `use` に渡す。画像なら、この端末に送る。 */
  const paste = (use: (text: string) => unknown) => {
    readClipboard().then(
      (clip) => {
        if (clip.kind === "image") return pane.files.send([{ file: clip.file, isFolder: false }]);
        // 確認を待つ間に別の端末に移っていたら、やめる。
        if (!pane.isActive) return;
        if (clip.kind === "neither") setHint(NOTHING_TO_PASTE);
        else use(clip.text);
      },
      // 読ませてもらえなければ、入力欄に貼り付けてもらう。
      () => pane.isActive && openField(),
    );
  };

  const pasteToTerminal = () => paste((text) => pane.afterComposing(() => pane.paste(text) || setHint(NOT_PASTED)));

  const notice = (
    <div class="hint" role="status">
      {hint && <p>{hint}</p>}
    </div>
  );

  return (
    <>
      <div class="write" ref={write} hidden={!writing}>
        <WriteField
          pane={pane}
          field={field}
          offline={offline}
          onFocus={() => setArrows(false)}
          send={send}
          paste={() => paste(insert)}
          leave={closeField}
        >
          {writing && notice}
        </WriteField>
      </div>
      <div
        class="keys"
        role="toolbar"
        aria-label="Special keys"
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
              <Key label="Arrows" face={<Icon name="arrows" />} aria-expanded={arrows} press={() => setArrows(!arrows)} />
            </div>
            <div class="page">
              <Key label="Paste" face="Paste" disabled={offline} press={pasteToTerminal} />
              <Key
                label="Input"
                face={<Icon name="write" />}
                aria-pressed={writing}
                press={writing ? () => toggleFocus(openField) : openField}
              />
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
        {!writing && notice}
        <div class="fixed">
          {!writing && (
            <HoldKey keys={keys} name="backspace" label="Backspace" disabled={offline}>
              <Icon name="backspace" />
            </HoldKey>
          )}
          {!writing && <Key label="Enter" face={<Icon name="enter" />} disabled={offline} press={() => keys.press("enter")} />}
          {!writing && <Key label="Shift+Enter" face={<ShiftEnter />} disabled={offline} press={() => keys.press("shiftEnter")} />}
          <Key
            label="Keyboard"
            face={<Icon name={typing && !writing ? "hideKeyboard" : "keyboard"} />}
            aria-pressed={typing && !writing}
            touch={writing ? undefined : leaveQuietField}
            press={writing ? closeField : () => toggleFocus(() => pane.focus(true))}
          />
          <Key label="Files" face={<Icon name="file" />} disabled={offline} press={pickFiles} />
        </div>
      </div>
    </>
  );
}

/**
 * キーボードを出さずにフォーカスしている端末の欄（`inputMode` が `none`）を、押す前に離しておく。
 * 押したときに離してすぐフォーカスし直すと、iPhone はフォーカスが変わらなかったとみなして、キーボードを出さない。
 * 触れたときと離したときは別の知らせなので、離したときのフォーカスが新しいフォーカスになる。
 */
function leaveQuietField(): void {
  const { activeElement } = document;
  if (activeElement instanceof HTMLTextAreaElement && activeElement.inputMode === "none") activeElement.blur();
}

type KeyProps = {
  /** 読み上げる名前。 */
  readonly label: string;
  /** 指やマウスが触れたとき。`press` は離したとき。 */
  readonly touch?: (() => void) | undefined;
  /** ボタンに見えるもの。なければ名前と同じ。 */
  readonly face?: ComponentChildren;
  readonly press: (button: Element) => void;
  readonly disabled?: boolean;
  readonly "aria-pressed"?: boolean;
  readonly "aria-expanded"?: boolean;
};

function Key({ label, face = label, press, touch, ...state }: KeyProps) {
  return (
    <button
      type="button"
      tabIndex={-1}
      aria-label={label}
      onPointerDown={touch}
      onClick={({ currentTarget }) => press(currentTarget)}
      {...state}
    >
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

const ShiftEnter = () => (
  <span class="shift">
    <Icon name="shift" />
    <Icon name="enter" />
  </span>
);

const isTextArea = (target: EventTarget | null) => target instanceof HTMLTextAreaElement;

/**
 * ソフトキーボードが出ているか。帯のキーボードのボタンで出したときだけ、出ている。
 * iPhone の Safari は、ファイルを選ぶメニューを出している間、`document.activeElement` も `focusout` もそのままで、
 * `blur` だけを知らせてキーボードをしまう。
 */
function useTyping(): boolean {
  const [typing, setTyping] = useState(() => isTyping(document.activeElement));
  useEffect(() => {
    const enter = ({ target }: FocusEvent) => setTyping(isTyping(target));
    const leave = ({ relatedTarget }: FocusEvent) => setTyping(isTyping(relatedTarget));
    document.addEventListener("focus", enter, { capture: true });
    document.addEventListener("blur", leave, { capture: true });
    return () => {
      document.removeEventListener("focus", enter, { capture: true });
      document.removeEventListener("blur", leave, { capture: true });
    };
  }, []);
  return typing;
}
