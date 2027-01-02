import { thisBrowser } from "./browser-label.ts";
import { type Barred, barredBy, readRefusal } from "./hub.ts";
import type { Place } from "./overview.ts";

/** 通知を押した知らせを待つ。このページが開いていなければ、sw.js が `#push=` を付けて開く。 */
export function listenForPush(open: (place: Place) => void) {
  function receive(data: unknown) {
    if (
      data &&
      typeof data === "object" &&
      "machine" in data &&
      "address" in data &&
      typeof data.machine === "string" &&
      typeof data.address === "string"
    )
      open({ machine: data.machine, address: data.address });
  }
  navigator.serviceWorker?.addEventListener("message", ({ data }) => {
    if (data?.kind === "push") receive(data);
  });
  const hash = location.hash;
  if (!hash.startsWith("#push=")) return;
  history.replaceState(history.state, "", location.pathname + location.search);
  try {
    receive(JSON.parse(decodeURIComponent(hash.slice(6))));
  } catch {}
}

/** 設定の文に出す機器の呼び名と、ホーム画面に足さないと通知を使えないか。 */
export function device() {
  const label = thisBrowser();
  const name = label.endsWith("iPhone") ? "iPhone" : label.endsWith("iPad") ? "iPad" : "browser";
  return { name, install: name !== "browser" && !label.startsWith("Home Screen app") };
}

/** このブラウザの購読をやめる。なければ何もしない。 */
export async function unsubscribe() {
  if (typeof navigator === "undefined") return;
  const registration = await navigator.serviceWorker?.getRegistration("/");
  const sub = await registration?.pushManager?.getSubscription();
  await sub?.unsubscribe();
}

/** 知らせる種類。入力待ちと完了。 */
export type Choices = { blocked: boolean; done: boolean };
/** `publicKey` は、Hub に鍵がないのに、オフにだけしたとき null。 */
export type Settings = { readonly publicKey: string | null; readonly settings: Choices | null };

export type PushReply =
  | ({ readonly kind: "ok" } & Settings)
  /** この Hub では、通知を使えない。 */
  | { readonly kind: "off" }
  /** このブラウザのプッシュサービスには、Hub が送らない。 */
  | { readonly kind: "unknownService" }
  | Barred;

/** Hub に届かないときと、ほかの答えのときは reject する。 */
export async function requestPush(path: "" | "/save" | "/off" | "/test", body: object = {}): Promise<PushReply> {
  const url = `/api/push${path}`;
  const response = await fetch(url, { method: "POST", redirect: "manual", signal: AbortSignal.timeout(10_000), body: JSON.stringify(body) });
  if (response.ok) return { kind: "ok", ...readSettings(await response.json()) };
  // 手元で動かす Hub には、この経路がない。
  if (response.status === 405) return { kind: "off" };
  if (response.status === 503 || response.status === 400) {
    const { reason } = await readRefusal(response.clone());
    if (reason === "pushOff") return { kind: "off" };
    if (reason === "pushServiceUnknown") return { kind: "unknownService" };
  }
  return barredBy(url, response);
}

function readSettings(reply: unknown): Settings {
  const { publicKey = null, settings } = reply as { publicKey?: unknown; settings?: Partial<Choices> | null };
  const isKey = publicKey === null || (typeof publicKey === "string" && /^[\w-]{87}$/.test(publicKey));
  const isChosen = settings === null || (typeof settings?.blocked === "boolean" && typeof settings.done === "boolean");
  if (!isKey || !isChosen) throw new Error("Can't read the answer of /api/push");
  return { publicKey, settings: settings as Choices | null };
}

/** このブラウザを購読して、Hub に渡す形で返す。`renew` なら、ブラウザに残っている購読を捨てて取り直す。Hub に設定がないのは、その購読がもう届かないからかもしれない。 */
export async function subscribe(publicKey: string, renew: boolean): Promise<object> {
  await navigator.serviceWorker.register("/sw.js");
  const registration = await navigator.serviceWorker.ready;
  const current = await registration.pushManager.getSubscription();
  const bytes = Uint8Array.from(atob(publicKey.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
  const old = current?.options.applicationServerKey;
  const previous = old && new Uint8Array(old);
  const same = !renew && previous?.length === bytes.length && bytes.every((byte, i) => byte === previous[i]);
  if (current && !same) await current.unsubscribe();
  const subscription = current && same ? current : await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes });
  const { endpoint, keys } = subscription.toJSON();
  return { endpoint, ...keys };
}
