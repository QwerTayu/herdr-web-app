import type { Place } from "./overview.ts";
import { thisBrowser } from "./browser-label.ts";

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

export function device() {
  const label = thisBrowser();
  const name = label.endsWith("iPhone") ? "iPhone" : label.endsWith("iPad") ? "iPad" : "browser";
  return { name, install: name !== "browser" && !label.startsWith("Home Screen app") };
}

export async function unsubscribe() {
  if (typeof navigator === "undefined") return;
  const registration = await navigator.serviceWorker?.getRegistration("/");
  const sub = await registration?.pushManager?.getSubscription();
  await sub?.unsubscribe();
}

export type Choices = { blocked: boolean; done: boolean };
export type Settings = { publicKey: string; settings: Choices | null };

export async function requestPush(path = "", body?: object): Promise<Settings | null> {
  const response = await fetch("/api/push" + path, {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(10000),
    body: JSON.stringify(body ?? {}),
  });
  const reply = await response.json();
  if (reply?.reason === "pushOff") return null;
  if (!response.ok) throw new Error();
  if (path === "/off") return null;
  const { publicKey, settings } = reply;
  if (
    typeof publicKey !== "string" ||
    !/^[\w-]{87}$/.test(publicKey) ||
    (settings !== null && (typeof settings?.blocked !== "boolean" || typeof settings?.done !== "boolean"))
  )
    throw new Error();
  return { publicKey, settings };
}

/** `renew` なら、ブラウザに残っている購読を捨てて取り直す。Hub に設定がないのは、その購読がもう届かないからかもしれない。 */
export async function savePush(publicKey: string, choices: Choices, renew: boolean) {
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
  return requestPush("/save", { endpoint, ...keys, ...choices });
}
