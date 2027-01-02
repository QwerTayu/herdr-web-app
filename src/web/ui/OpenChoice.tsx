import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { type AbsolutePath, type FileViewerKind, fileName } from "../../protocol/index.ts";
import { callOn, type FileLoad, filesOn } from "../file-load.ts";
import { HtmlViewer } from "../html-viewer.ts";
import { ImageViewer } from "../image-viewer.ts";
import type { Machine } from "../machine.ts";
import { MarkdownViewer } from "../markdown-viewer.ts";
import {
  choicesFor,
  isMacBrowser,
  type OpenOption,
  type PathKind,
  PathProbe,
  remoteOf,
  runOpenAction,
  startDownload,
  thisBrowser,
} from "../open-choice.ts";
import type { Pane } from "../pane.ts";
import { listed } from "../panes.ts";
import { PdfViewer } from "../pdf-viewer.ts";
import { useStore } from "../store.ts";
import type { Workspace } from "../workspace.ts";
import { touch } from "../pointer.ts";
import { HtmlBody, HtmlHead } from "./HtmlView.tsx";
import { MarkdownBody, MarkdownHead, pressMarkdownKey } from "./MarkdownView.tsx";
import { PdfBody, PdfHead, pressPdfKey } from "./PdfView.tsx";
import { formatBytes, ImageBody, ImageHead, Loading, pressImageKey, problemText, shortFolder, ViewerIcon, ViewerKeys } from "./ViewerView.tsx";

// 端末に出たパスを押したときに、このブラウザだけに重ねて出す小窓と、View here を選んだときに開く
// ブラウザ内だけの重ねビューアー窓。アプリの文書（herdr-app）は書き換えない。
// Download はマシンのファイルを読んで、ブラウザが動いているこの機器に保存する。

type ChoiceState = {
  readonly kind: "choice";
  readonly machine: Machine;
  readonly on: string | null;
  readonly path: AbsolutePath;
  readonly pathKind: PathKind;
  /** macOS かどうか。調べている間は null。 */
  readonly isMac: boolean | null;
  readonly pane: Pane;
};

type ViewerState = {
  readonly kind: "viewer";
  readonly machine: Machine;
  readonly on: string | null;
  readonly path: AbsolutePath;
  readonly viewerKind: FileViewerKind;
  readonly pane: Pane;
};

type Overlay = ChoiceState | ViewerState;

export type OpenChoiceControl = {
  readonly isOpen: boolean;
  readonly overlay: ComponentChildren;
  /** 確かめている間と、開けなかったときの知らせ。見出しを隠さないように、端末の場所（`.stage`）の中に置く。 */
  readonly notice: ComponentChildren;
};

const STOPS = "button:not(:disabled), input:not(:disabled), select:not(:disabled)";

function trapTab(root: HTMLElement | null, event: KeyboardEvent): void {
  if (event.key !== "Tab" || !root) return;
  event.preventDefault();
  const stops = [...root.querySelectorAll<HTMLElement>(STOPS)];
  if (stops.length === 0) return root.focus({ preventScroll: true });
  const at = stops.indexOf(document.activeElement as HTMLElement);
  const next = event.shiftKey ? (at < 0 ? stops.length - 1 : at - 1) : at + 1;
  stops[(next + stops.length) % stops.length]?.focus();
}

export function useOpenChoice(workspace: Workspace): OpenChoiceControl {
  const [overlay, setOverlay] = useState<Overlay | null>(null);
  const overlayRef = useRef<Overlay | null>(null);
  overlayRef.current = overlay;
  const wide = useStore(workspace.wide);
  /** 閉じたときにフォーカスを戻す先。 */
  const before = useRef<HTMLElement | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const probe = useMemo(() => new PathProbe(setNotice), []);
  const seq = useRef(0);
  /** 確かめているか、知らせを出しているパスを押した端末。 */
  const asked = useRef<Pane | null>(null);
  const { opened } = useStore(workspace.state);

  useEffect(
    () => () => {
      seq.current++;
      probe.cancel();
    },
    [probe],
  );

  // その端末が見えなくなったら、確かめも知らせもやめる。あとで別の画面に突然出さない。
  useEffect(() => {
    if (!asked.current) return;
    if (opened?.kind === "view" && [...opened.panes.values()].includes(asked.current)) return;
    asked.current = null;
    seq.current++;
    probe.cancel();
  }, [opened, probe]);

  const close = (pane?: Pane) => {
    seq.current++;
    probe.cancel();
    overlayRef.current = null;
    setOverlay(null);
    const back = before.current;
    before.current = null;
    if (pane && pane.state.get().kind !== "closed") pane.focus();
    else if (back?.isConnected) back.focus();
  };

  useEffect(() => {
    return workspace.panes.onOpenPath((pane, rawPaths) => {
      if (overlayRef.current !== null) return;
      const id = seq.current;
      asked.current = pane;
      const { machine, address } = pane.target;
      const on = remoteOf(address);
      const terminal = listed(pane.target);
      const cwd = terminal?.foreground?.cwd || terminal?.cwd || null;
      const focusBefore = document.activeElement instanceof HTMLElement ? document.activeElement : null;

      void (async () => {
        const found = await probe.probe(rawPaths, {
          machine: machine.name,
          cwd,
          on,
          call: callOn(machine),
          readHome: () => {
            const cached = workspace.hosts.peekHome(machine, on);
            return cached ? Promise.resolve(cached) : workspace.hosts.home(machine, on);
          },
        });
        if (!found || seq.current !== id || overlayRef.current !== null) return;

        asked.current = null;
        before.current = focusBefore;
        const knownMac = workspace.hosts.peekIsMac(machine, on);
        const next: ChoiceState = { kind: "choice", machine, on, path: found.path, pathKind: found.kind, isMac: knownMac, pane };
        overlayRef.current = next;
        setOverlay(next);
        if (knownMac === null) {
          const isMac = await workspace.hosts.isMac(machine, on);
          if (seq.current !== id) return;
          setOverlay((current) =>
            current?.kind === "choice" && current.path === found.path && current.machine === machine && current.on === on
              ? { ...current, isMac }
              : current,
          );
        }
      })();
    });
  }, [workspace, probe]);

  const openViewer = (state: ChoiceState, viewerKind: FileViewerKind) => {
    const next: ViewerState = { kind: "viewer", machine: state.machine, on: state.on, path: state.path, viewerKind, pane: state.pane };
    overlayRef.current = next;
    setOverlay(next);
  };

  return {
    isOpen: overlay !== null,
    overlay:
      overlay?.kind === "choice" ? (
        <ChoiceDialog
          state={overlay}
          sheet={!wide}
          onView={(viewerKind) => openViewer(overlay, viewerKind)}
          onClose={() => close(overlay.pane)}
        />
      ) : overlay?.kind === "viewer" ? (
        <OverlayViewer state={overlay} sheet={!wide} onClose={() => close(overlay.pane)} />
      ) : null,
    notice: notice && !overlay && (
      <div class="made" style={{ pointerEvents: "none" }}>
        <div class="notice" role="status">
          <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{notice}</span>
        </div>
      </div>
    ),
  };
}

type ChoiceDialogProps = {
  readonly state: ChoiceState;
  readonly sheet: boolean;
  readonly onView: (kind: FileViewerKind) => void;
  readonly onClose: () => void;
};

/** 小窓が今していること。 */
type Doing =
  | { readonly kind: "idle" }
  /** マシンで `open` か `open -R` を動かしている。 */
  | { readonly kind: "opening" }
  /** マシンのファイルを読み、この機器に保存している。 */
  | { readonly kind: "saving"; readonly load: FileLoad<Blob> };

function ChoiceDialog({ state, sheet, onView, onClose }: ChoiceDialogProps) {
  const { machine, on, path, pathKind, isMac } = state;
  const machineLabel = on ?? machine.name;
  const options = useMemo(
    () => choicesFor(path, isMac === true, pathKind, { isMac: isMacBrowser(thisBrowser()), machine: machineLabel }),
    [path, isMac, pathKind, machineLabel],
  );
  const [doing, setDoing] = useState<Doing>({ kind: "idle" });
  const [error, setError] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const live = useRef(true);
  /** 畳むときに、読んでいるものをやめるため。 */
  const doingNow = useRef<Doing>(doing);
  doingNow.current = doing;

  useEffect(
    () => () => {
      live.current = false;
      if (doingNow.current.kind === "saving") doingNow.current.load.dispose();
    },
    [],
  );
  useLayoutEffect(() => root.current?.focus({ preventScroll: true }), []);

  /** 読むのをやめ、選択肢に戻る。 */
  const stopSaving = () => {
    if (doingNow.current.kind === "saving") doingNow.current.load.dispose();
    setDoing({ kind: "idle" });
  };

  const saveFailed = (text: string) => {
    if (!live.current) return;
    if (doingNow.current.kind === "saving") doingNow.current.load.dispose();
    setError(text);
    setDoing({ kind: "idle" });
  };

  const choose = (n: number) => {
    const option: OpenOption | undefined = options[n - 1];
    if (doing.kind !== "idle" || !option) return;
    if (option.kind === "view") {
      onView(option.viewerKind);
      return;
    }
    if (option.kind === "download") {
      const next: Doing = { kind: "saving", load: startDownload(filesOn(machine, on), path) };
      // 次に描くまでの間に畳まれても、読んでいるものをやめられるようにする。
      doingNow.current = next;
      setError(null);
      setDoing(next);
      return;
    }
    setDoing({ kind: "opening" });
    setError(null);
    void runOpenAction(callOn(machine), on, option.action, path).then((problem) => {
      if (!live.current) return;
      if (problem !== null) {
        setError(problem);
        setDoing({ kind: "idle" });
        return;
      }
      onClose();
    });
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      return onClose();
    }
    trapTab(root.current, event);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const buttons = [...(root.current?.querySelectorAll<HTMLButtonElement>("button.choice-option:not(:disabled)") ?? [])];
      if (buttons.length === 0) return;
      event.preventDefault();
      const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
      const next = event.key === "ArrowDown" ? at + 1 : at < 0 ? buttons.length - 1 : at - 1;
      buttons[(next + buttons.length) % buttons.length]?.focus();
      return;
    }
    if (event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
    if (event.key === "Enter" && document.activeElement === root.current) {
      event.preventDefault();
      if (!event.repeat) choose(1);
      return;
    }
    if (/^[1-9]$/.test(event.key)) {
      const n = Number(event.key);
      if (n <= options.length) {
        event.preventDefault();
        if (!event.repeat) choose(n);
      }
    }
  };

  const name = fileName(path);
  const shortcutHint =
    doing.kind === "opening"
      ? "Opening…"
      : options.length > 1
        ? `1–${options.length} choose · ↵ first · esc close`
        : options.length === 1
          ? "1 / ↵ choose · esc close"
          : "esc close";

  return (
    <>
      <div class="scrim" onClick={onClose} />
      <div
        ref={root}
        class={sheet ? "dialog open-choice sheet" : "dialog open-choice"}
        role="dialog"
        aria-modal="true"
        aria-label={name}
        tabIndex={-1}
        onKeyDown={onKeyDown}
      >
        <header class="choice-head">
          <h2 title={name}>{name}</h2>
          <p class="choice-path" title={path}>
            {path}
          </p>
        </header>
        {doing.kind === "saving" ? (
          <Saving load={doing.load} name={name} onSaved={onClose} onFailed={saveFailed} onCancel={stopSaving} />
        ) : (
          <>
            {options.length > 0 && (
              <div class="choice-list">
                {options.map((option, index) => (
                  <button
                    key={option.label}
                    type="button"
                    class="choice-option"
                    disabled={doing.kind !== "idle"}
                    onClick={() => choose(index + 1)}
                  >
                    <span class="choice-num">{index + 1}</span>
                    <span class="choice-body">
                      <span class="choice-label">{option.label}</span>
                      <span class="choice-hint">{option.hint}</span>
                    </span>
                  </button>
                ))}
              </div>
            )}
            {options.length === 0 && (
              <p class="muted">
                {isMac === null
                  ? "Checking machine…"
                  : isMac
                    ? "A folder can only be opened on the machine's own screen, and this page isn't on a Mac."
                    : "A folder can't be opened here on a non-macOS machine."}
              </p>
            )}
            {error && (
              <p class="error" role="alert">
                {error}
              </p>
            )}
            {sheet || touch() ? (
              <div class="actions">
                <button type="button" onClick={onClose}>
                  Cancel
                </button>
              </div>
            ) : (
              <p class="shortcuts">{shortcutHint}</p>
            )}
          </>
        )}
      </div>
    </>
  );
}

/** 読んだ中身を、ブラウザが動いているこの機器に保存させる。 */
function saveToDevice(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.rel = "noopener";
  document.body.append(link);
  link.click();
  link.remove();
  // 押してすぐ捨てると保存が始まらないブラウザがあるので、しばらく置いてから捨てる。
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

type SavingProps = {
  readonly load: FileLoad<Blob>;
  readonly name: string;
  readonly onSaved: () => void;
  readonly onFailed: (text: string) => void;
  readonly onCancel: () => void;
};

/** 読んでいる間の進み具合とやめる道。読み終えたら、この機器に保存して小窓を畳む。 */
function Saving({ load, name, onSaved, onFailed, onCancel }: SavingProps) {
  const state = useStore(load.state);
  /** 保存するのも、わけを見せるのも 1 度だけ。 */
  const settled = useRef(false);

  useEffect(() => {
    if (settled.current) return;
    if (state.kind === "read") {
      settled.current = true;
      saveToDevice(state.value, name);
      onSaved();
      return;
    }
    if (state.kind === "failed") {
      settled.current = true;
      onFailed(`Couldn't download it. ${problemText(state.problem)}`);
    }
  }, [state, name, onSaved, onFailed]);

  if (state.kind !== "reading") return null;
  const { received, total } = state;
  return (
    <div class="choice-saving">
      <span class="choice-hint" role="status">
        Downloading {formatBytes(received)}
        {total !== null && ` / ${formatBytes(total)}`}…
      </span>
      <progress value={received} max={total ?? undefined} />
      <div class="actions">
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}

type OverlayViewerProps = {
  readonly state: ViewerState;
  readonly sheet: boolean;
  readonly onClose: () => void;
};

/** ブラウザの中だけに重ねて開くビューアー。閉じたらモデルを捨て、元の端末にフォーカスを戻す。 */
function OverlayViewer({ state: { machine, on, path, viewerKind }, sheet, onClose }: OverlayViewerProps) {
  const root = useRef<HTMLDivElement>(null);
  const model = useMemo(() => {
    const files = filesOn(machine, on);
    if (viewerKind === "image") return new ImageViewer(files, path);
    if (viewerKind === "pdf") return new PdfViewer(files, path);
    if (viewerKind === "html") return new HtmlViewer(files, path);
    return new MarkdownViewer(files, path);
  }, [machine, on, path, viewerKind]);

  useEffect(() => () => model.dispose(), [model]);
  useLayoutEffect(() => root.current?.focus({ preventScroll: true }), []);

  const machineLabel = on ?? machine.name;
  const viewer = { kind: viewerKind, file: path } as const;

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      return onClose();
    }
    if (model.kind === "pdf") pressPdfKey(model, event);
    else if (model.kind === "markdown") pressMarkdownKey(model, event);
    else if (model.kind === "image") pressImageKey(model, event);
  };

  return (
    <>
      <div class="scrim" onClick={onClose} />
      <div
        ref={root}
        class={sheet ? "viewer-dialog viewer sheet-viewer" : "viewer-dialog viewer"}
        role="dialog"
        aria-modal="true"
        aria-label={fileName(path)}
        tabIndex={-1}
        onKeyDown={onKeyDown}
      >
        <div class="pane">
          <header class="head">
            <ViewerIcon viewer={viewer} />
            {sheet ? (
              <span class="name">{fileName(path)}</span>
            ) : model.kind === "pdf" ? (
              <PdfHead model={model} />
            ) : model.kind === "html" ? (
              <HtmlHead model={model} />
            ) : model.kind === "markdown" ? (
              <MarkdownHead model={model} shortFolder={shortFolder} formatBytes={formatBytes} />
            ) : (
              <ImageHead model={model} />
            )}
            <button type="button" class="zoom viewer-close" aria-label="Close" onClick={onClose}>
              ×
            </button>
          </header>
          <div class="body">
            {model.kind === "pdf" ? (
              <PdfBody model={model} machine={machineLabel} />
            ) : model.kind === "html" ? (
              <HtmlBody model={model} machine={machineLabel} />
            ) : model.kind === "markdown" ? (
              <MarkdownBody model={model} renderLoading={(props) => <Loading {...props} machine={machineLabel} />} />
            ) : (
              <ImageBody model={model} machine={machineLabel} />
            )}
          </div>
          {sheet && <ViewerKeys model={model} />}
        </div>
      </div>
    </>
  );
}
