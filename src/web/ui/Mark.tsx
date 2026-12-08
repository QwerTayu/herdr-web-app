import type { Terminal } from "../../protocol/index.ts";
import type { AgentStatus } from "../layout.ts";
import { type Program, programOf } from "../programs.ts";
import { Icon } from "./Icon.tsx";

export const STATUS_LABEL: Record<AgentStatus, string> = {
  blocked: "Needs you",
  done: "Done",
  working: "Working",
  idle: "Idle",
};

type MarkProps = {
  readonly status: AgentStatus | null;
  /** 待機も出す。たくさん並ぶところでは、人が見るべきものだけにする。 */
  readonly idle?: boolean;
};

/** 状態の印。Herdr アプリと同じ形で、入力待ちと完了は点、作業中は回る輪、待機は灰色の輪。 */
export function StatusMark({ status, idle = false }: MarkProps) {
  if (!status || (status === "idle" && !idle)) return null;
  const label = STATUS_LABEL[status];
  return <i class={`mark ${status}`} role="img" aria-label={label} title={label} />;
}

/**
 * 組み立てに入れた絵。ファイルの名前（`claude.svg`）から、公開する場所へ。どれも別のファイルにして、同じところから読む。
 * Content-Security-Policy が、data: の画像を許さないため。
 */
const PICTURES: ReadonlyMap<string, string> = new Map(
  Object.entries(import.meta.glob<string>("./programs/*.svg", { query: "?no-inline", import: "default", eager: true })).map(
    ([path, url]) => [path.slice("./programs/".length), url],
  ),
);

/**
 * プログラムの絵。名前は、指を載せたときと読み上げに出す。Herdr アプリと同じに、単色の絵は周りの文字の色で、
 * ほかは絵の色のまま描く。絵を入れていないプログラムと、まだわからない端末は、端末の絵にする。
 */
export function ProgramIcon({ terminal }: { terminal: Terminal | null }) {
  return <ProgramPicture program={terminal && programOf(terminal)} />;
}

/** プログラムの絵。端末から決めずに、表のプログラムを渡すところで使う。 */
export function ProgramPicture({ program }: { program: Program | null }) {
  if (!program) {
    return (
      <span class="program" aria-hidden="true">
        <Icon name="terminal" />
      </span>
    );
  }
  const picture = PICTURES.get(program.icon);
  return (
    <span class="program" role="img" aria-label={program.name} title={program.name}>
      {!picture ? (
        <Icon name="terminal" />
      ) : program.tint ? (
        <i class="tint" style={{ "--picture": `url("${picture}")` }} />
      ) : (
        <img src={picture} alt="" />
      )}
    </span>
  );
}
