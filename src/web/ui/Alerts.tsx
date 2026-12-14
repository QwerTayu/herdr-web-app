import { useEffect, useState } from "preact/hooks";
import { alertsPlace } from "../preferences.ts";
import { useStore } from "../store.ts";
import type { Workspace } from "../workspace.ts";
import { keepFocus } from "./focus.ts";
import type { Go } from "./go.ts";
import { Icon } from "./Icon.tsx";
import { STATUS_LABEL, StatusMark } from "./Mark.tsx";

/** 並べる帯の数。これより多ければ、古いものを「+N more」にまとめる。 */
const SHOWN = 3;

/**
 * 見ていない端末の知らせ（alerts.ts）。1 件 1 本の帯で、押すとその端末を開き、× で消す。
 * 上にいる間は「完了」も消さない。下から積み、いちばん新しいものが上に来る。
 */
export function Alerts({ workspace, go }: { workspace: Workspace; go: Go }) {
  const alerts = useStore(workspace.alerts.state);
  const place = useStore(alertsPlace);
  const [expanded, expand] = useState(false);
  const isFew = alerts.length <= SHOWN;
  // 減って並べきれるようになったら、次に増えたときは、またまとめて始める。
  useEffect(() => {
    if (isFew) expand(false);
  }, [isFew]);
  if (alerts.length === 0) return null;
  const shown = expanded ? alerts : alerts.slice(-SHOWN);
  const rest = alerts.length - shown.length;
  const hold = (on: boolean) => () => workspace.alerts.hold("pointer", on);
  return (
    <div class="alerts" data-place={place} role="status" aria-label="Agent notices" onPointerEnter={hold(true)} onPointerLeave={hold(false)}>
      {rest > 0 && (
        <button type="button" class="alert rest" onMouseDown={keepFocus} onClick={() => expand(true)}>
          +{rest} more
        </button>
      )}
      {shown.map(({ id, status, space, message }) => (
        <div key={id} class={`alert ${status}`} data-alert={status}>
          <button type="button" class="open" title={`Open ${space}`} onMouseDown={keepFocus} onClick={() => go(() => workspace.openAlert(id))}>
            <StatusMark status={status} />
            <b>{space}</b>
            <span>{message || STATUS_LABEL[status]}</span>
          </button>
          <button type="button" class="dismiss" aria-label="Dismiss" title="Dismiss" onMouseDown={keepFocus} onClick={() => workspace.alerts.dismiss(id)}>
            <Icon name="close" />
          </button>
        </div>
      ))}
    </div>
  );
}
