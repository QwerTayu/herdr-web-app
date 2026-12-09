import { useEffect, useReducer } from "preact/hooks";
import type { CloseReason } from "../../protocol/index.ts";
import { IDLE_MS } from "../app.ts";
import type { Machine, MachineState, RestReason, StopReason } from "../machine.ts";
import { isOver, type Pane } from "../pane.ts";
import { useStore } from "../store.ts";
import { keepFocus, useFocusBack } from "./focus.ts";

const STOPPED: Record<StopReason, string> = {
  hostKeyMismatch: "The host key doesn't match the registered one, so the connection was dropped.",
  loginRefused: "SSH login was refused.",
  misconfigured: "The Hub is misconfigured. Check the SSH_KEY secret and vpc_networks in wrangler.jsonc.",
  unsupportedCore: "Can't connect: the herdr-core version doesn't match.",
};

const RESTING: Record<RestReason, string> = {
  hidden: "The connection pauses while the screen is hidden.",
  idle: `Paused after ${Math.round(IDLE_MS / 60_000)} minutes without activity. Touch or press any key to reconnect.`,
};

export const MACHINE_LABEL: Record<MachineState["kind"], string> = {
  connecting: "Connecting…",
  online: "Connected",
  waiting: "Disconnected",
  paused: "Paused",
  stopped: "Can't connect",
};

/** つながっていないマシンについて、何が起きているかと、できること。 */
export function MachineNotice({ machine }: { machine: Machine }) {
  const state = useStore(machine.state);
  switch (state.kind) {
    case "online":
      return null;
    case "connecting":
      return <p class="notice">Connecting…</p>;
    case "waiting":
      return (
        <p class="notice">
          <span>
            {state.reason === "unreachable"
              ? "Can't reach it. It may be asleep. "
              : "Connection lost. "}
            <Countdown until={state.retryAt} />
          </span>
          <button type="button" onClick={() => machine.retry()}>
            Retry now
          </button>
        </p>
      );
    case "paused":
      return <p class="notice">{RESTING[state.reason]}</p>;
    case "stopped":
      return (
        <p class="notice problem">
          <span>{STOPPED[state.reason]}</span>
          <button type="button" onClick={() => machine.retry()}>
            Try again
          </button>
        </p>
      );
  }
}

function Countdown({ until }: { until: number }) {
  const [, tick] = useReducer<number, void>((count) => count + 1, 0);
  useEffect(() => {
    const timer = setInterval(() => tick(), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.ceil((until - Date.now()) / 1000);
  return <>{`Reconnecting in ${Math.max(1, seconds)}s.`}</>;
}

/** 見出しに出す、プログラムの終わり方。 */
export function endLabel({ exitCode }: CloseReason): string {
  return exitCode === null ? "Exited" : `Exited (code ${exitCode})`;
}

/** 開いた端末が、ふつうに打てる状態でないときに、画面の上に重ねて出す。 */
export function PaneNotice({ pane, isActive }: { pane: Pane; isActive: boolean }) {
  const state = useStore(pane.state);
  const { machine } = pane.target;
  switch (state.kind) {
    case "opening":
      return <Waiting machine={machine} online="Opening…" />;
    case "reconnecting":
      return <Waiting machine={machine} online="Reconnecting…" />;
    case "unavailable":
      return <Waiting machine={machine} online="Can't connect to this terminal now. Retrying until it connects." />;
    case "open":
      // 並べて見せているだけの端末は、触れば合う。
      if (state.fitted || !isActive) return null;
      return (
        <p class="notice late">
          <span>Shown at another screen's size.</span>
          <button type="button" onClick={() => pane.takeSize()}>
            Fit to this screen
          </button>
        </p>
      );
    case "ended":
    case "closed":
      // 終わり方は、最後の画面を隠さないように、見出しに出す。
      return null;
    case "refused":
      return <p class="notice problem">{refusal(state.error)}</p>;
  }
}

type DraftProps = {
  readonly pane: Pane;
  /** 「Close」が消えたあとに、打つ先。 */
  readonly back: Pane | null;
};

/** 入力欄からこの端末に入れた文が、届いたかどうかわからないとき。戻せなかった文は、ここに出す。 */
export function DraftNotice({ pane: { key, drafts }, back }: DraftProps) {
  const uncertain = useStore(drafts.uncertain).get(key);
  const notice = useFocusBack(back);
  return (
    <div class="sending" role="status" ref={notice} onMouseDown={keepFocus}>
      {uncertain && (
        <div class="notice">
          <div class="text">
            <p>
              {uncertain.returned
                ? "Couldn't tell whether your text arrived. It's back in the input; if it's not in the terminal, send it again."
                : "Couldn't tell whether the next text arrived. If it's not in the terminal, write it again."}
            </p>
            {!uncertain.returned && <p class="lost">{uncertain.text}</p>}
          </div>
          <div class="actions">
            <button type="button" onClick={() => drafts.dismiss(key)}>
              Close
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/** 開いている途中。マシンとつながっていなければ、そのわけとできることを出す。 */
export function Waiting({ machine, online }: { machine: Machine; online: string }) {
  const { kind } = useStore(machine.state);
  return kind === "online" ? <p class="notice late">{online}</p> : <MachineNotice machine={machine} />;
}

function refusal(error: Error): string {
  return isOver(error) ? "This terminal has ended." : `Couldn't open it. ${error.message}`;
}
