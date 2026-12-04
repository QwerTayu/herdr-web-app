import type { AgentStatus } from "../layout.ts";
import { Icon } from "./Icon.tsx";

export const STATUS_LABEL: Record<AgentStatus, string> = {
  blocked: "入力待ち",
  done: "完了",
  working: "作業中",
  idle: "待機",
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

/** エージェントか、ほかの端末か。 */
export const ProgramIcon = ({ isAgent }: { isAgent: boolean }) => (
  <span class={`program ${isAgent ? "agent" : ""}`}>
    <Icon name={isAgent ? "agent" : "terminal"} />
  </span>
);
