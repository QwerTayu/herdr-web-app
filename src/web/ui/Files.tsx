import type { ComponentChildren, VNode } from "preact";
import { useEffect, useId, useLayoutEffect, useRef } from "preact/hooks";
import type { Source } from "../overview.ts";
import type { Pane } from "../pane.ts";
import { type Left, listed } from "../panes.ts";
import type { Picked } from "../prepare.ts";
import type { Failure, FileSender } from "../sending.ts";
import { useStore } from "../store.ts";
import { folderOf } from "../terminals.ts";
import { focusesTerminal, keepFocus } from "./focus.ts";
import { nameOfViewed } from "./Tabs.tsx";

/** その端末に、ファイルを送る。送ったあとは、続けて打てるようにする。 */
export function sendFiles(pane: Pane, files: readonly Picked[]): void {
  pane.files.send(files);
  if (pane.isActive && focusesTerminal()) pane.focus();
}

/**
 * ファイルを選ぶ画面。`open` は、人が `button` を押したその場で呼ぶ。選んだものは、押したときの端末に送る。
 * `field` は、選んでいる間に切れても、帯をめくっても、端末が替わっても、選んだものを受け取れるように、置いたままにする。
 */
export function useFilePicker(): { readonly field: VNode; open(button: Element, pane: Pane): void } {
  const input = useRef<HTMLInputElement>(null);
  const picking = useRef<Pane | null>(null);
  return {
    open(button, pane) {
      const field = input.current;
      if (!field) return;
      picking.current = pane;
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
          if (picking.current) sendFiles(picking.current, files);
        }}
      />
    ),
  };
}

/** F6 で、打つ先と、送っているファイルの知らせを行き来する。xterm は Tab も端末に送るので、ほかのキーを使う。 */
export function useNoticeKey(active: Pane | null): void {
  useEffect(() => {
    const move = (event: KeyboardEvent) => {
      const { key, shiftKey, ctrlKey, altKey, metaKey } = event;
      if (key !== "F6" || shiftKey || ctrlKey || altKey || metaKey) return;
      const buttons = [...document.querySelectorAll<HTMLElement>(".sending button:first-of-type")];
      const visible = buttons.filter((button) => button.getClientRects().length > 0);
      // 打つ先の知らせを先に選ぶ。
      const button = visible.find((button) => button.closest("[data-active=true]")) ?? visible[0];
      if (!button) return;
      event.preventDefault();
      event.stopPropagation();
      if (document.activeElement?.closest(".sending")) active?.focus();
      else button.focus();
    };
    addEventListener("keydown", move, { capture: true });
    return () => removeEventListener("keydown", move, { capture: true });
  }, [active]);
}

type LeftProps = { readonly left: readonly Left[]; readonly sources: readonly Source[]; readonly back: Pane | null };

/**
 * 見えなくなった端末の知らせ。どの端末に送るものだったかを、見出しと同じ名前とフォルダで出す。
 * 同じ名前とフォルダの端末がほかにもあれば、番号も出す。
 */
export function LeftNotices({ left, sources, back }: LeftProps) {
  const call = (machine: string, address: string, terminal: Left["terminal"]) => ({
    id: sources.length > 1 ? `${machine}/${address}` : address,
    name: nameOfViewed({ address, terminal }),
    folder: terminal && folderOf(terminal),
  });
  const recipients = left.map(({ key, files, target, terminal }) => ({
    key,
    files,
    ...call(target.machine.name, target.address, listed(target) ?? terminal),
  }));
  const others = sources.flatMap(({ name, terminals }) => terminals.map((terminal) => call(name, terminal.address, terminal)));
  return (
    <>
      {recipients.map(({ key, files, id, name, folder }) => {
        const isShared = [...recipients, ...others].some((other) => other.id !== id && other.name === name && other.folder === folder);
        return (
          <SendingNotice key={key} files={files} back={back}>
            <p class="to">
              送り先: <span class="name">{name}</span> <small>{folder}</small> {isShared && <small class="id">{id}</small>}
            </p>
          </SendingNotice>
        );
      })}
    </>
  );
}

type SendingProps = {
  readonly files: FileSender;
  /** 知らせのボタンが消えたあとに、打つ先。 */
  readonly back: Pane | null;
  /** 送れなかったわけの前に出すもの。 */
  readonly children?: ComponentChildren;
};

/** 端末 1 つに送っているところと、送れなかったもの。ボタンを押しても、端末に続けて打てる。 */
export function SendingNotice({ files, back, children }: SendingProps) {
  const state = useStore(files.state);
  const notice = useRef<HTMLDivElement>(null);
  const question = useId();
  // キーボードで移ったボタンは、押すか送り終えると消える。指とマウスでは、初めからフォーカスは端末にある。
  const hadFocus = notice.current?.contains(document.activeElement);
  useLayoutEffect(() => {
    if (hadFocus && !notice.current?.contains(document.activeElement)) back?.focus();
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
            {children}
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
