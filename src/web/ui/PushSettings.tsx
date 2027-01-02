import { useEffect, useState } from "preact/hooks";
import { device, requestPush, savePush, unsubscribe, type Settings, type Choices } from "../push.ts";

export function PushSettings() {
  const { name, install } = device();
  const supported = "Notification" in window && "serviceWorker" in navigator && "PushManager" in window;
  const [hub, setHub] = useState<Settings | null>();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [denied, setDenied] = useState(supported && Notification.permission === "denied");
  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setNote("");
    try {
      await action();
    } catch {
      setNote("Couldn’t update notifications. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  };
  const load = () =>
    run(async () => {
      const result = await requestPush();
      if (result?.settings && supported) {
        const worker = await navigator.serviceWorker.getRegistration("/");
        if (!(await worker?.pushManager?.getSubscription())) result.settings = null;
      }
      setHub(result);
    });
  useEffect(() => {
    void load();
  }, []);
  function controls() {
    if (hub === null) return <p>Push notifications aren’t available on this Hub.</p>;
    if (!hub) return busy || !note ? <p>Loading…</p> : <button onClick={load}>Try again</button>;
    if (install)
      return (
        <>
          <p>To get notifications on {name}, open this app from the Home Screen.</p>
          <ol>
            <li>Tap Share in Safari.</li>
            <li>Tap Add to Home Screen.</li>
            <li>Open herdr-web and come back here.</li>
          </ol>
        </>
      );
    if (!supported) return <p>This browser doesn’t support push notifications.</p>;
    if (denied) return <p>Notifications are blocked. Allow notifications in your browser or device settings, then reopen this page.</p>;
    const { publicKey, settings } = hub;
    const save = async (choices: Choices) => setHub(await savePush(publicKey, choices, settings === null));
    if (!settings)
      return (
        <>
          <p>Get a notification on this {name} when an agent waits for input, even when this app is closed.</p>
          <button
            class="enable"
            disabled={busy}
            onClick={() =>
              run(async () => {
                const permission = await Notification.requestPermission();
                if (permission === "granted") await save({ blocked: true, done: false });
                else if (permission === "denied") setDenied(true);
                else setNote("Allow notifications to turn them on.");
              })
            }
          >
            Turn on
          </button>
        </>
      );
    return (
      <>
        {(["blocked", "done"] as const).map((kind) => (
          <label key={kind}>
            {kind === "blocked" ? "Waiting for input" : "Finished"}
            <input
              type="checkbox"
              role="switch"
              checked={settings[kind]}
              disabled={busy}
              onChange={(event) => {
                const next = event.currentTarget.checked;
                event.currentTarget.checked = settings[kind];
                void run(() => save({ ...settings, [kind]: next }));
              }}
            />
          </label>
        ))}
        <p>Sent within about a minute.</p>
        <button
          disabled={busy}
          onClick={() =>
            run(async () => {
              const result = await requestPush("/test");
              setHub(result);
              if (result?.settings) return setNote("Test notification sent.");
              if (!result) return;
              setNote("The subscription on this browser no longer works. Turn notifications on again.");
              await unsubscribe();
            })
          }
        >
          Send a test
        </button>
        <button
          disabled={busy}
          onClick={() =>
            run(async () => {
              await requestPush("/off");
              setHub({ publicKey, settings: null });
              await unsubscribe();
            })
          }
        >
          Turn off on this {name}
        </button>
      </>
    );
  }
  return (
    <>
      <h3>Push notifications</h3>
      <div class="push-settings">
        {controls()}
        {note && <p role="status">{note}</p>}
      </div>
    </>
  );
}
