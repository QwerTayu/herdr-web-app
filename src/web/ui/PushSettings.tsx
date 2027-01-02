import { useEffect, useState } from "preact/hooks";
import type { App } from "../app.ts";
import { type Choices, device, type PushReply, type Settings, subscribe, unsubscribe } from "../push.ts";

/** 設定の窓の、このブラウザへの通知。`app` は、断られたときにログインか登録の画面へ移る。 */
export function PushSettings({ app }: { app: App }) {
  const { name, install } = device();
  const supported = "Notification" in window && "serviceWorker" in navigator && "PushManager" in window;
  /** Hub の答え。まだなければ undefined、この Hub で使えなければ null。 */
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
  /** 答えを見せる。設定を見せられるときだけ、それを返す。 */
  const show = (reply: Awaited<ReturnType<App["push"]>>): Extract<PushReply, { kind: "ok" }> | null => {
    if (reply?.kind === "ok") {
      setHub(reply);
      return reply;
    }
    if (reply?.kind === "off") setHub(null);
    if (reply?.kind === "unknownService") setNote("This Hub can’t send to this browser’s push service.");
    return null;
  };
  const load = () =>
    run(async () => {
      const reply = await app.push("");
      const worker = supported ? await navigator.serviceWorker.getRegistration("/") : undefined;
      const isSubscribed = !supported || Boolean(await worker?.pushManager?.getSubscription());
      show(reply?.kind === "ok" && !isSubscribed ? { ...reply, settings: null } : reply);
    });
  useEffect(() => {
    void load();
  }, []);
  function controls() {
    if (hub === null || hub?.publicKey === null) return <p>Push notifications aren’t available on this Hub.</p>;
    if (!hub) return busy || !note ? <p>Loading…</p> : <button type="button" onClick={load}>Try again</button>;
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
    const save = async (choices: Choices) =>
      show(await app.push("/save", { ...(await subscribe(publicKey, settings === null)), ...choices }));
    if (!settings)
      return (
        <>
          <p>Get a notification on this {name} when an agent waits for input, even when this app is closed.</p>
          <button
            type="button"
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
                void run(async () => void (await save({ ...settings, [kind]: next })));
              }}
            />
          </label>
        ))}
        <p>Sent within about a minute. An agent that starts waiting in the first minute after you turn this on isn't included.</p>
        <button
          type="button"
          disabled={busy}
          onClick={() =>
            run(async () => {
              const reply = show(await app.push("/test"));
              if (!reply) return;
              if (reply.settings) return setNote("Test notification sent.");
              setNote("The subscription on this browser no longer works. Turn notifications on again.");
              await unsubscribe();
            })
          }
        >
          Send a test
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() =>
            run(async () => {
              if (show(await app.push("/off"))) await unsubscribe();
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
      <h3 id="settings-push">Push notifications</h3>
      <div class="push-settings" role="group" aria-labelledby="settings-push">
        {controls()}
        {note && <p role="status">{note}</p>}
      </div>
    </>
  );
}
