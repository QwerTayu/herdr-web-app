import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { type AbsolutePath, type FileViewerKind, fileName } from "../../protocol/index.ts";
import { callOn, filesOn } from "../file-load.ts";
import { ImageViewer } from "../image-viewer.ts";
import type { Machine } from "../machine.ts";
import { MarkdownViewer } from "../markdown-viewer.ts";
import { choicesFor, type OpenOption, remoteOf, runOpenAction } from "../open-choice.ts";
import type { Pane } from "../pane.ts";
import { listed } from "../panes.ts";
import { PdfViewer } from "../pdf-viewer.ts";
import { useStore } from "../store.ts";
import { resolveTerminalPath } from "../terminal-links.ts";
import type { Workspace } from "../workspace.ts";
import { MarkdownBody, MarkdownHead } from "./MarkdownView.tsx";
import { PdfBody, PdfHead, pressPdfKey } from "./PdfView.tsx";
import { formatBytes, ImageBody, ImageHead, Loading, pressImageKey, shortFolder, ViewerIcon, ViewerKeys } from "./ViewerView.tsx";

// 端末に出たパスを押したときに、このブラウザだけに重ねて出す小窓（Herdr アプリの open-choice と同じ並び）と、
// View を選んだときに開くブラウザ内だけの重ねビューアー窓。アプリの文書（herdr-app）は書き換えない。

type ChoiceState = {
  readonly kind: "choice";
  readonly machine: Machine;
  readonly on: string | null;
  readonly path: AbsolutePath;
  /** macOS かどうか。調べている間は null。 */
  readonly isMac: boolean | null;
  /** 端末のパスから開いたときの、その端末。ビューアーから開いたときは null。 */
  readonly pane: Pane | null;
};

type ViewerState = {
  readonly kind: "viewer";
  readonly machine: Machine;
  readonly on: string | null;
  readonly path: AbsolutePath;
  readonly viewerKind: FileViewerKind;
  readonly pane: Pane | null;
};

type Overlay = ChoiceState | ViewerState;

export type OpenChoiceControl = {
  readonly isOpen: boolean;
  readonly overlay: ComponentChildren;
};

const touch = (): boolean => matchMedia("(any-pointer: coarse)").matches;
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
  const wide = useStore(workspace.wide);
  /** 閉じたときにフォーカスを戻す先。 */
  const before = useRef<HTMLElement | null>(null);
  const seq = useRef(0);

  const close = (pane: Pane | null) => {
    seq.current++;
    setOverlay(null);
    const back = before.current;
    before.current = null;
    if (pane && pane.state.get().kind !== "closed") pane.focus();
    else if (back?.isConnected) back.focus();
  };

  /** 小窓を出す。macOS かどうかがまだわからなければ、調べてから並びを足す。 */
  const askChoice = (id: number, machine: Machine, on: string | null, path: AbsolutePath, pane: Pane | null) => {
    const knownMac = workspace.hosts.peekIsMac(machine, on);
    setOverlay({ kind: "choice", machine, on, path, isMac: knownMac, pane });
    if (knownMac !== null) return;
    void (async () => {
      const isMac = await workspace.hosts.isMac(machine, on);
      if (seq.current !== id) return;
      setOverlay((current) =>
        current?.kind === "choice" && current.path === path && current.machine === machine && current.on === on ? { ...current, isMac } : current,
      );
    })();
  };

  useEffect(() => {
    return workspace.panes.onOpenPath((pane, rawPath) => {
      const id = ++seq.current;
      const { machine, address } = pane.target;
      const on = remoteOf(address);
      const terminal = listed(pane.target);
      const cwd = terminal?.foreground?.cwd || terminal?.cwd || null;
      before.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;

      void (async () => {
        const home = rawPath.startsWith("~/") ? (workspace.hosts.peekHome(machine, on) ?? (await workspace.hosts.home(machine, on))) : null;
        if (seq.current !== id) return;
        const resolved = resolveTerminalPath(rawPath, { cwd, home });
        if (!resolved) return;
        askChoice(id, machine, on, resolved, pane);
      })();
    });
  }, [workspace]);

  // files の木から頼まれたファイル。パスはもう絶対パスなので、そのまま同じ小窓に入れる。
  useEffect(() => {
    return workspace.openFiles.listen(({ machine, on, path }) => {
      before.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      askChoice(++seq.current, machine, on, path, null);
    });
  }, [workspace]);

  const openViewer = (state: ChoiceState, viewerKind: FileViewerKind) => {
    setOverlay({ kind: "viewer", machine: state.machine, on: state.on, path: state.path, viewerKind, pane: state.pane });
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
  };
}

type ChoiceDialogProps = {
  readonly state: ChoiceState;
  readonly sheet: boolean;
  readonly onView: (kind: FileViewerKind) => void;
  readonly onClose: () => void;
};

function ChoiceDialog({ state, sheet, onView, onClose }: ChoiceDialogProps) {
  const { machine, on, path, isMac } = state;
  const options = useMemo(() => choicesFor(path, isMac === true), [path, isMac]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const live = useRef(true);

  useEffect(() => () => void (live.current = false), []);
  useLayoutEffect(() => root.current?.focus({ preventScroll: true }), []);

  const choose = (n: number) => {
    const option: OpenOption | undefined = options[n - 1];
    if (busy || !option) return;
    if (option.kind === "view") {
      onView(option.viewerKind);
      return;
    }
    setBusy(true);
    setError(null);
    void runOpenAction(callOn(machine), on, option.action, path).then((problem) => {
      if (!live.current) return;
      if (problem !== null) {
        setError(problem);
        setBusy(false);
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
  const shortcutHint = busy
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
        {options.length > 0 && (
          <div class="choice-list">
            {options.map((option, index) => (
              <button key={option.label} type="button" class="choice-option" disabled={busy} onClick={() => choose(index + 1)}>
                <span class="choice-num">{index + 1}</span>
                <span class="choice-body">
                  <span class="choice-label">{option.label}</span>
                  <span class="choice-hint">{option.hint}</span>
                </span>
              </button>
            ))}
          </div>
        )}
        {isMac === null && options.length === 0 && <p class="muted">Checking machine…</p>}
        {isMac === false && options.length === 0 && <p class="muted">This file can't be opened here on a non-macOS machine.</p>}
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
      </div>
    </>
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
