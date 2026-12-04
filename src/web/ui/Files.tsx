import type { VNode } from "preact";
import { useEffect, useId, useLayoutEffect, useRef } from "preact/hooks";
import type { Pane, Target } from "../pane.ts";
import type { Picked } from "../prepare.ts";
import type { Failure } from "../sending.ts";
import { useStore } from "../store.ts";
import { focusesTerminal, keepFocus } from "./focus.ts";

/** 開いている端末に、ファイルを送る。送ったあとは、続けて打てるようにする。 */
export function sendFiles(pane: Pane, files: readonly Picked[], target: Target | null): void {
  pane.files.send(files, target);
  if (focusesTerminal()) pane.focus();
}

/**
 * ファイルを選ぶ画面。`open` は、人が `button` を押したその場で呼ぶ。
 * `field` は、選んでいる間に切れても、帯をめくっても、端末が替わっても、選んだものを受け取れるように、置いたままにする。
 */
export function useFilePicker(pane: Pane): { readonly field: VNode; open(button: Element): void } {
  const input = useRef<HTMLInputElement>(null);
  /** 選び始めたときに開いていた端末。 */
  const target = useRef<Target | null>(null);
  return {
    open(button) {
      const field = input.current;
      if (!field) return;
      target.current = pane.target;
      // iPhone と iPad は、この欄のあるところを起点に、メニューを出す。
      const at = button.getBoundingClientRect();
      const frame = field.offsetParent?.getBoundingClientRect();
      field.style.left = `${at.left - (frame?.left ?? 0)}px`;
      field.style.top = `${at.top - (frame?.top ?? 0)}px`;
      field.style.width = `${at.width}px`;
      field.style.height = `${at.height}px`;
      field.click();
    },
    // 種類を絞らないので、iPhone と iPad では、写真・カメラ・ファイルのどれからも選べる。
    field: (
      <input
        ref={input}
        class="picker"
        type="file"
        multiple
        tabIndex={-1}
        aria-hidden="true"
        onChange={({ currentTarget }) => {
          const files = [...(currentTarget.files ?? [])].map((file) => ({ file, isFolder: false }));
          // 空にしないと、続けて同じファイルを選んだときに知らされない。
          currentTarget.value = "";
          sendFiles(pane, files, target.current);
        }}
      />
    ),
  };
}

/** 送っているところと、送れなかったもの。ボタンを押しても、端末に続けて打てる。 */
export function SendingNotice({ pane }: { pane: Pane }) {
  const { files } = pane;
  const state = useStore(files.state);
  const notice = useRef<HTMLDivElement>(null);
  const question = useId();
  useEffect(() => {
    // xterm は Tab も端末に送るので、ほかのキーで行き来する。
    const move = (event: KeyboardEvent) => {
      const button = notice.current?.querySelector("button");
      const { key, shiftKey, ctrlKey, altKey, metaKey } = event;
      if (key !== "F6" || shiftKey || ctrlKey || altKey || metaKey || !button?.getClientRects().length) return;
      event.preventDefault();
      event.stopPropagation();
      if (notice.current?.contains(document.activeElement)) pane.focus();
      else button.focus();
    };
    addEventListener("keydown", move, { capture: true });
    return () => removeEventListener("keydown", move, { capture: true });
  }, [pane]);
  // キーボードで移ったボタンは、押すか送り終えると消える。指とマウスでは、初めからフォーカスは端末にある。
  const hadFocus = notice.current?.contains(document.activeElement);
  useLayoutEffect(() => {
    if (hadFocus && !notice.current?.contains(document.activeElement)) pane.focus();
  });
  return (
    <div class="sending" role="status" ref={notice} onMouseDown={keepFocus}>
      {state.kind === "waiting" && (
        <p class="notice">
          <span>つながったら、ファイルを送ります。</span>
          <button type="button" onClick={() => files.cancel()}>
            やめる
          </button>
        </p>
      )}
      {state.kind === "sending" && (
        <p class="notice late">
          <span>ファイルを送っています{state.total > 1 && `（${state.index}/${state.total}）`}</span>
          <progress aria-hidden="true" value={state.progress ?? undefined} />
          <button type="button" onClick={() => files.cancel()}>
            やめる
          </button>
        </p>
      )}
      {state.kind === "asking" && (
        <div class="notice" role="group" aria-labelledby={question}>
          <p class="text" id={question}>
            このブラウザでは、{state.names.map(quote).join("")}から、撮った場所や日時の記録を除けません。送ると、記録も一緒に届きます。
          </p>
          <div class="actions">
            <kbd>F6 で選ぶ</kbd>
            <button type="button" onClick={() => files.decide(false)}>
              送らない
            </button>
            <button type="button" onClick={() => files.decide(true)}>
              そのまま送る
            </button>
          </div>
        </div>
      )}
      {state.kind === "failed" && (
        <div class="notice">
          <div class="text">
            {state.sent > 0 && <p>{state.sent} つは送りました。</p>}
            {Object.entries(Object.groupBy(state.failures, explain)).map(([why, failures = []]) => (
              <p key={why}>
                {namesOf(failures)}: {why}
              </p>
            ))}
          </div>
          <div class="actions">
            {state.retriable && (
              <button type="button" onClick={() => files.retry()}>
                もう一度送る
              </button>
            )}
            <button type="button" onClick={() => files.cancel()}>
              閉じる
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

const WHY: Record<Exclude<Failure["why"], "refused">, string> = {
  folder: "フォルダは送れません。zip などの 1 つのファイルにまとめてください。",
  empty: "空のファイルなので、送っていません。",
  tooBig: "8 MB を超えるので、送っていません。",
  unreadable: "読めなかったので、送っていません。",
  left: "端末を離れたので、送っていません。",
  disconnected: "接続が切れたので、送れませんでした。",
  uncertain: "届いたかどうかわかりません。場所は貼り付けていません。",
  ended: "端末が終わっているので、送れませんでした。",
};

const explain = (failure: Failure): string =>
  failure.why === "refused" ? `送れませんでした。${failure.message}` : WHY[failure.why];

/** 長い名前は、初めと、拡張子のある終わりだけを出す。 */
function quote(name: string): string {
  const chars = [...name.normalize("NFC")];
  return `「${chars.length > 24 ? `${chars.slice(0, 14).join("")}…${chars.slice(-9).join("")}` : name}」`;
}

/** 同じわけのものが多いときは、初めの 2 つだけを名前で出す。 */
function namesOf(failures: readonly Failure[]): string {
  const names = failures.slice(0, 2).map(({ name }) => quote(name));
  return names.join("") + (failures.length > 2 ? `ほか ${failures.length - 2} つ` : "");
}
