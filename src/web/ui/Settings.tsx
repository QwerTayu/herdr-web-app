import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { App } from "../app.ts";
import type { Browsers, RegisteredBrowser } from "../hub.ts";
import { type AlertsPlace, alertsPlace, TEXT_SIZE, textSize } from "../preferences.ts";
import { browserDates, browserName, sortBrowsers } from "../registered.ts";
import { useStore } from "../store.ts";
import { APP_VERSION } from "../version.ts";
import { Feedback } from "./Feedback.tsx";
import { trapTab } from "./focus.ts";
import { Icon } from "./Icon.tsx";
import { PushSettings } from "./PushSettings.tsx";
import { Ask } from "./Registration.tsx";

// 設定の窓。区画を左に並べ、右に中身を出す。狭い画面では、下から出る全面のシートにし、区画は上に横に並べる。

/** 一覧の見出しの、題のすぐ右に置く、開くボタンと窓。 */
export function Settings({ app, sheet }: { app: App; sheet: boolean }) {
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const dismiss = () => {
    setOpen(false);
    app.keepRegistration();
  };
  const close = () => {
    dismiss();
    opener.current?.focus({ preventScroll: true });
  };
  return (
    <>
      <button ref={opener} type="button" class="settings-open" aria-label="Settings" title="Settings" onClick={() => setOpen(true)}>
        <Icon name="gear" />
      </button>
      {open && <SettingsWindow app={app} sheet={sheet} close={close} dismiss={dismiss} />}
    </>
  );
}

const SECTIONS = [
  { key: "browsers", label: "Browsers" },
  { key: "notices", label: "Notices" },
  { key: "text", label: "Text size" },
  { key: "about", label: "About" },
  { key: "feedback", label: "Feedback" },
] as const;

type Section = (typeof SECTIONS)[number]["key"];

/** `dismiss` は、開くボタンにフォーカスを返さずに閉じる。 */
function SettingsWindow({ app, sheet, close, dismiss }: { app: App; sheet: boolean; close: () => void; dismiss: () => void }) {
  useEffect(() => {
    // 通知で開いた端末がフォーカスを取る。ここで戻すと、打ったキーがボタンに行く。
    const clicked = ({ data }: MessageEvent) => {
      if (data?.kind === "push" && data.machine && data.address) dismiss();
    };
    navigator.serviceWorker?.addEventListener("message", clicked);
    return () => navigator.serviceWorker?.removeEventListener("message", clicked);
  }, [dismiss]);
  const [section, setSection] = useState<Section>("browsers");
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => root.current?.focus({ preventScroll: true }), []);
  // 押したボタンが消えるか使えなくなると、フォーカスは body に落ちる。そこで打たれた Esc と Tab も、窓が受ける。
  useEffect(() => {
    const stray = (event: KeyboardEvent) => {
      if (event.target === document.body) keyDown(event);
    };
    document.addEventListener("keydown", stray);
    return () => document.removeEventListener("keydown", stray);
  });
  const keyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      return close();
    }
    trapTab(root.current, event);
  };
  return (
    <>
      <div class="scrim" onClick={close} />
      <div
        ref={root}
        class={sheet ? "dialog settings sheet" : "dialog settings"}
        role="dialog"
        aria-modal="true"
        aria-label="Settings"
        tabIndex={-1}
        onKeyDown={keyDown}
      >
        <header>
          <h2>Settings</h2>
          <button type="button" class="settings-close" aria-label="Close" onClick={close}>
            <Icon name="close" />
          </button>
        </header>
        <div class="settings-body">
          <nav class="settings-nav" aria-label="Sections">
            {SECTIONS.map(({ key, label }) => (
              <button key={key} type="button" aria-current={key === section} onClick={() => setSection(key)}>
                {label}
              </button>
            ))}
          </nav>
          <section class="settings-pane" aria-label={SECTIONS.find(({ key }) => key === section)?.label}>
            {section === "browsers" && (
              <>
                <h3 id="settings-browsers">Registered browsers</h3>
                <BrowserList app={app} />
              </>
            )}
            {section === "notices" && (
              <>
                <PushSettings app={app} />
                <NoticePlace />
              </>
            )}
            {section === "text" && <TextSize />}
            {section === "about" && <About />}
            {section === "feedback" && <Feedback app={app} />}
          </section>
        </div>
      </div>
    </>
  );
}

type Listing =
  | { readonly kind: "loading" }
  | { readonly kind: "failed" }
  | { readonly kind: "shown"; readonly browsers: readonly RegisteredBrowser[] };

/** 確かめているもの。`this` と `all` は、このブラウザの登録も外れるので、外したあとにログアウトする。 */
type Asking = { readonly kind: "one"; readonly id: string } | { readonly kind: Browsers };

function BrowserList({ app }: { app: App }) {
  const [listing, setListing] = useState<Listing>({ kind: "loading" });
  const [asking, setAsking] = useState<Asking | null>(null);
  const load = async () => {
    setListing({ kind: "loading" });
    const browsers = await app.browsers();
    // 入れてもらえなければ、もう別の画面に移っている。
    setListing(browsers === null ? { kind: "failed" } : { kind: "shown", browsers: sortBrowsers(browsers) });
  };
  useEffect(() => void load(), []);
  /** やめたら、確かめを開いたボタンにフォーカスを戻す。 */
  const back = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (asking !== null || back.current === null) return;
    document.querySelector<HTMLElement>(back.current)?.focus();
    back.current = null;
  }, [asking]);
  const cancel = () => {
    app.keepRegistration();
    const id = asking?.kind === "one" ? asking.id : listing.kind === "shown" ? listing.browsers.find(({ current }) => current)?.id : undefined;
    back.current = asking?.kind === "all" ? ".settings .remove-all" : `.settings [data-id="${id}"] .remove`;
    setAsking(null);
  };

  if (listing.kind === "loading") return <p class="muted">Loading…</p>;
  if (listing.kind === "failed") {
    return (
      <p class="problem" role="alert">
        No answer from the Hub.{" "}
        <button type="button" class="link" onClick={() => void load()}>
          Try again
        </button>
      </p>
    );
  }
  return (
    <>
      {/* 登録を使わない手元のつなぎ口だけ。 */}
      {listing.browsers.length === 0 && <p class="muted">No browsers are registered here.</p>}
      <ul class="browsers">
        {listing.browsers.map((row) => (
          <li key={row.id} class="browser-row" data-id={row.id}>
            <div class="browser-name">
              {browserName(row)}
              {row.current && <span class="this-browser">This browser</span>}
            </div>
            <div class="browser-dates">{browserDates(row)}</div>
            {!isAsking(asking, row) && (
              <button
                type="button"
                class="remove"
                aria-label={`Remove ${browserName(row)}`}
                onClick={() => setAsking(row.current ? { kind: "this" } : { kind: "one", id: row.id })}
              >
                Remove
              </button>
            )}
            {asking?.kind === "this" && row.current && <Ask app={app} browsers="this" onCancel={cancel} />}
            {asking?.kind === "one" && asking.id === row.id && (
              <AskOne app={app} row={row} onCancel={cancel} onRemoved={() => (setAsking(null), void load())} />
            )}
          </li>
        ))}
      </ul>
      {asking?.kind === "all" ? (
        <Ask app={app} browsers="all" onCancel={cancel} />
      ) : (
        <button type="button" class="remove-all" onClick={() => setAsking({ kind: "all" })}>
          Remove all browsers…
        </button>
      )}
    </>
  );
}

const isAsking = (asking: Asking | null, row: RegisteredBrowser) =>
  (asking?.kind === "this" && row.current) || (asking?.kind === "one" && asking.id === row.id);

type AskOneProps = { readonly app: App; readonly row: RegisteredBrowser; readonly onCancel: () => void; readonly onRemoved: () => void };

/** ほかのブラウザの登録を外す前に、その行の中で確かめる。 */
function AskOne({ app, row, onCancel, onRemoved }: AskOneProps) {
  const [step, setStep] = useState<"asking" | "sending" | "failed">("asking");
  const cancel = useRef<HTMLButtonElement>(null);
  // 送っている間はボタンが使えず、フォーカスが外れる。答えが来たら Cancel に戻す。
  useLayoutEffect(() => {
    if (step !== "sending") cancel.current?.focus();
  }, [step]);
  const name = browserName(row);
  const text = {
    asking: `Remove ${name}? Its open terminals stop within about 15 seconds. To use it again, it needs a new code from your authenticator app.`,
    sending: "Removing…",
    failed: "No answer from the Hub, so it's unclear whether it was removed. Remove it again.",
  }[step];
  const remove = async () => {
    setStep("sending");
    if (await app.unregisterOther(row.id)) onRemoved();
    else setStep("failed");
  };
  return (
    <div class="notice unregister-ask" role="group" aria-label={`Remove ${name}`}>
      <p role="alert" class={step === "failed" ? "problem" : ""}>
        {text}
      </p>
      <button type="button" ref={cancel} disabled={step === "sending"} onClick={onCancel}>
        Cancel
      </button>
      <button type="button" class="this" disabled={step === "sending"} onClick={() => void remove()}>
        Remove
      </button>
    </div>
  );
}

const PLACES: readonly { readonly value: AlertsPlace; readonly label: string }[] = [
  { value: "bottom-right", label: "Bottom right" },
  { value: "top-center", label: "Top center" },
];

/** 見ていない端末の知らせを出す場所。選ぶと、出ている帯もすぐに動く。 */
function NoticePlace() {
  const place = useStore(alertsPlace);
  return (
    <>
      <h3 id="settings-notices">Where notices appear in the app</h3>
      <div class="place-choices" role="radiogroup" aria-labelledby="settings-notices">
        {PLACES.map(({ value, label }) => (
          <label key={value} class="place-choice">
            <input type="radio" name="alerts-place" value={value} checked={place === value} onChange={() => alertsPlace.set(value)} />
            <span>{label}</span>
            {/* 帯が出る場所の絵。 */}
            <span class="place-picture" data-place={value} aria-hidden="true">
              <i />
              <i />
            </span>
          </label>
        ))}
      </div>
      <p class="muted">Shown when an agent in a terminal you aren't viewing waits for input or finishes.</p>
    </>
  );
}

/** 端末の文字の大きさ。変えると、開いている端末がすぐに描き直される。 */
function TextSize() {
  const size = useStore(textSize);
  return (
    <>
      <h3 id="settings-text">Terminal text size</h3>
      <div class="text-size">
        <button type="button" aria-label="Smaller" disabled={size <= TEXT_SIZE.min} onClick={() => textSize.set(size - 1)}>
          −
        </button>
        <output aria-live="polite">{size} px</output>
        <button type="button" aria-label="Larger" disabled={size >= TEXT_SIZE.max} onClick={() => textSize.set(size + 1)}>
          +
        </button>
        {size !== TEXT_SIZE.initial && (
          <button type="button" class="link" onClick={() => textSize.set(TEXT_SIZE.initial)}>
            Reset to {TEXT_SIZE.initial} px
          </button>
        )}
      </div>
      <div class="text-preview" style={{ fontSize: `${size}px` }} aria-hidden="true">
        ~ $ npm run check
      </div>
      <p class="muted">Only in this browser. Markdown, PDF and other viewers keep their own size.</p>
    </>
  );
}

const RELEASES = "https://github.com/QwerTayu/herdr-web-app/releases";

function About() {
  return (
    <>
      <h3 id="settings-about">About</h3>
      <p class="about-version">Version {APP_VERSION}</p>
      <p>
        <a class="link" href={RELEASES} target="_blank" rel="noopener noreferrer">
          What's new (GitHub releases)
        </a>
      </p>
    </>
  );
}
