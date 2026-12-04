import { useEffect, useReducer } from "preact/hooks";
import { type CloseReason, HcError } from "../../protocol/index.ts";
import type { Machine, MachineState, StopReason } from "../machine.ts";
import type { PaneState } from "../pane.ts";
import { useStore } from "../store.ts";

const STOPPED: Record<StopReason, string> = {
  hostKeyMismatch: "ホスト鍵が登録した値と違うので、つなぐのをやめました。",
  loginRefused: "SSH のログインを断られました。",
  signInNeeded: "ログインし直す必要があります。",
  registrationNeeded: "このブラウザの登録が切れたか、外されました。",
  unsupportedCore: "herdr-core の版が合わないので、つなげません。",
};

/** ページを開き直すと先に進めるものの、ボタンの名前。 */
const REOPEN: Partial<Record<StopReason, string>> = { signInNeeded: "ログインする", registrationNeeded: "登録する" };

export const MACHINE_LABEL: Record<MachineState["kind"], string> = {
  connecting: "つないでいます",
  online: "接続中",
  waiting: "切れています",
  stopped: "つなげません",
};

/** つながっていないマシンについて、何が起きているかと、できること。 */
export function MachineNotice({ machine }: { machine: Machine }) {
  const state = useStore(machine.state);
  switch (state.kind) {
    case "online":
      return null;
    case "connecting":
      return <p class="notice">つないでいます。</p>;
    case "waiting":
      return (
        <p class="notice">
          <span>
            {state.reason === "unreachable"
              ? "届きません。スリープしているかもしれません。"
              : "接続が切れました。"}
            <Countdown until={state.retryAt} />
          </span>
          <button type="button" onClick={() => machine.retry()}>
            今すぐ
          </button>
        </p>
      );
    case "stopped": {
      const reopen = REOPEN[state.reason];
      return (
        <p class="notice problem">
          <span>{STOPPED[state.reason]}</span>
          {reopen ? (
            <ReopenButton label={reopen} />
          ) : (
            <button type="button" onClick={() => machine.retry()}>
              もう一度試す
            </button>
          )}
        </p>
      );
    }
  }
}

/** ページを開き直す。ログインの画面は Hub の手前で、登録の画面はページを読んだあとに出る。 */
export function ReopenButton({ label }: { label: string }) {
  return (
    <button type="button" onClick={() => location.reload()}>
      {label}
    </button>
  );
}

function Countdown({ until }: { until: number }) {
  const [, tick] = useReducer<number, void>((count) => count + 1, 0);
  useEffect(() => {
    const timer = setInterval(() => tick(), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.ceil((until - Date.now()) / 1000);
  return <>{`${Math.max(1, seconds)} 秒後につなぎ直します。`}</>;
}

/** 見出しの右端に出す、プログラムの終わり方。 */
export function endLabel({ exitCode }: CloseReason): string {
  return exitCode === null ? "終了" : `終了（コード ${exitCode}）`;
}

/** 開いた端末が、ふつうに打てる状態でないときに、画面の上に重ねて出す。 */
export function PaneNotice({ state, takeSize }: { state: PaneState; takeSize: () => void }) {
  switch (state.kind) {
    case "empty":
      return null;
    case "opening":
      return <Waiting machine={state.target.machine} online="開いています。" />;
    case "reconnecting":
      return <Waiting machine={state.target.machine} online="つなぎ直しています。" />;
    case "unavailable":
      return <Waiting machine={state.target.machine} online="今はこの端末につなげません。つながるまで試し続けます。" />;
    case "open":
      if (state.fitted) return null;
      return (
        <p class="notice late">
          <span>ほかの画面の大きさで表示しています。</span>
          <button type="button" onClick={takeSize}>
            この画面に合わせる
          </button>
        </p>
      );
    case "ended":
      // 最後の画面を隠さないように、見出しに出す。
      return null;
    case "refused":
      return <p class="notice problem">{refusal(state.error)}</p>;
  }
}

function Waiting({ machine, online }: { machine: Machine; online: string }) {
  const { kind } = useStore(machine.state);
  return kind === "online" ? <p class="notice late">{online}</p> : <MachineNotice machine={machine} />;
}

function refusal(error: Error): string {
  const kind = error instanceof HcError ? error.kind : null;
  if (kind === "not_found" || kind === "finished") return "この端末は終わっています。";
  return `開けませんでした。${error.message}`;
}
