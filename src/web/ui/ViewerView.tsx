import { useEffect, useLayoutEffect, useRef } from "preact/hooks";
import { type AbsolutePath, MAX_READ_BYTES, parentFolder, type Viewer } from "../../protocol/index.ts";
import type { LoadProblem, LoadState } from "../file-load.ts";
import {
  canvasOf,
  type ImageState,
  type ImageViewer,
  keepPoint,
  type Point,
  type Size,
  scaleOf,
  sized,
  ZOOM_STEP,
} from "../image-viewer.ts";
import { type Rect, viewerName } from "../layout.ts";
import { useStore } from "../store.ts";
import type { ViewedViewer } from "../view.ts";
import type { ViewerModel } from "../viewers.ts";
import { ChangesBody, ChangesHead, ChangesKeys, pressChangesKey } from "./ChangesView.tsx";
import { BackButton, FileBackBar, FileTreeBody, FileTreeHead, FileTreeKeys, pressFileTreeKey, useOpenedFile } from "./FileTreeView.tsx";
import { GitGraphBody, GitGraphHead, GitGraphKeys, pressGitKey } from "./GitGraphView.tsx";
import { Icon, type IconName } from "./Icon.tsx";
import { MarkdownBody, MarkdownHead, MarkdownKeys, pressMarkdownKey } from "./MarkdownView.tsx";
import { placeStyle } from "./PaneView.tsx";
import { PdfBody, PdfHead, PdfKeys, pressPdfKey } from "./PdfView.tsx";

// Herdr アプリの mod の場所。端末と同じ枠に、mod の絵、ファイルの名前、そのビューアーのボタンを並べる。

type Props = {
  readonly viewed: ViewedViewer;
  readonly rect: Rect;
  /** ブラウザで描ける種類なら、その中身。 */
  readonly model: ViewerModel | null;
  /** 打つ先。キーは、ここに届く。 */
  readonly isTarget: boolean;
  /** 見出し。狭い画面では出さない。 */
  readonly head: {
    readonly zoomed: boolean;
    /** 並べて見せるものがなければ null。 */
    readonly toggleZoom: (() => void) | null;
  } | null;
  /** 人がここを押した。 */
  readonly choose: () => void;
};

export function ViewerView({ viewed, rect, model, isTarget, head, choose }: Props) {
  const slot = useRef<HTMLElement>(null);
  // 打つ先になったら、キーがここに届くようにする。端末にフォーカスがあると、ソフトキーボードもしまう。
  useLayoutEffect(() => {
    if (isTarget && !slot.current?.contains(document.activeElement)) slot.current?.focus({ preventScroll: true });
  }, [isTarget]);
  // files の木が画像・PDF・Markdown を開いていたら、その場所は、そのビューアーとして見せる。
  const opened = useOpenedFile(model);
  // 押した行は、中身を入れ替えるときに消える。キー（Esc など）の受け取り先を、この場所に戻す。
  useLayoutEffect(() => {
    if (opened && !slot.current?.contains(document.activeElement)) slot.current?.focus({ preventScroll: true });
  }, [opened?.path]);
  const tree = opened && model?.kind === "files" ? model : null;
  const shown: ViewerModel | null = opened?.model ?? model;
  const viewer = opened?.viewer ?? viewed.viewer;
  return (
    <section
      ref={slot}
      class="slot viewer"
      style={placeStyle(rect)}
      data-viewer={viewed.id}
      data-active={isTarget}
      aria-label={viewerName(viewer)}
      tabIndex={-1}
      onPointerDown={choose}
      onKeyDown={(event) => {
        // 開いたファイルは、Esc で閉じて木に戻る。ビューアーのキー（← → や +-）は、そのまま効く。
        if (tree && event.key === "Escape") {
          event.preventDefault();
          tree.back();
          return;
        }
        if (shown?.kind === "pdf") pressPdfKey(shown, event);
        else if (shown?.kind === "git-graph") pressGitKey(shown, event);
        else if (shown?.kind === "changes") pressChangesKey(shown, event);
        else if (shown?.kind === "files") pressFileTreeKey(shown, event);
        else if (shown?.kind === "markdown") pressMarkdownKey(shown, event);
        else if (shown?.kind === "image") pressImageKey(shown, event);
      }}
    >
      <div class="pane">
        {head && (
          <header class="head">
            <ViewerIcon viewer={viewer} />
            {model?.kind === "files" && <BackButton model={model} />}
            {shown?.kind === "pdf" ? (
              <PdfHead model={shown} />
            ) : shown?.kind === "git-graph" ? (
              <GitGraphHead model={shown} />
            ) : shown?.kind === "changes" ? (
              <ChangesHead model={shown} />
            ) : shown?.kind === "files" ? (
              <FileTreeHead model={shown} />
            ) : shown?.kind === "markdown" ? (
              <MarkdownHead model={shown} shortFolder={shortFolder} formatBytes={formatBytes} />
            ) : shown ? (
              <ImageHead model={shown} />
            ) : (
              <span class="name">{viewerName(viewer)}</span>
            )}
            {head.toggleZoom && (
              <button
                type="button"
                class="zoom"
                aria-label={head.zoomed ? "Restore layout" : "Maximize pane"}
                onClick={(event) => {
                  event.stopPropagation();
                  head.toggleZoom?.();
                }}
              >
                <Icon name={head.zoomed ? "unzoom" : "zoom"} />
              </button>
            )}
          </header>
        )}
        <div class="body">
          {/* 見出しのないせまい画面では、木に戻る ← を中身の上に出す。 */}
          {tree && opened && !head ? (
            <div class="file-open">
              <FileBackBar model={tree} name={opened.name} />
              <div class="file-open-body">{<Inside shown={shown} machine={viewed.machine} head={head} viewer={viewer} />}</div>
            </div>
          ) : (
            <Inside shown={shown} machine={viewed.machine} head={head} viewer={viewer} />
          )}
        </div>
      </div>
    </section>
  );
}

/** 場所の中身。種類ごとに振り分ける。 */
function Inside({
  shown,
  machine,
  head,
  viewer,
}: {
  readonly shown: ViewerModel | null;
  readonly machine: string;
  readonly head: Props["head"];
  readonly viewer: Viewer;
}) {
  return shown?.kind === "pdf" ? (
    <PdfBody model={shown} machine={machine} />
  ) : shown?.kind === "git-graph" ? (
    <GitGraphBody model={shown} machine={machine} />
  ) : shown?.kind === "changes" ? (
    <ChangesBody model={shown} machine={machine} showSummary={!head} />
  ) : shown?.kind === "files" ? (
    <FileTreeBody model={shown} machine={machine} showPath={!head} />
  ) : shown?.kind === "markdown" ? (
    <MarkdownBody model={shown} renderLoading={(props) => <Loading {...props} machine={machine} />} />
  ) : shown ? (
    <ImageBody model={shown} machine={machine} />
  ) : (
    <Unshown viewer={viewer} />
  );
}

const ICONS: Readonly<Record<Viewer["kind"], IconName>> = {
  image: "image",
  markdown: "markdown",
  pdf: "pdf",
  "git-graph": "git",
  changes: "changes",
  files: "folder",
  other: "mod",
};

/** 端末の段とタブの段で、端末の絵の代わりに出す。 */
export const ViewerIcon = ({ viewer }: { viewer: Viewer }) => (
  <span class="program viewer">
    <Icon name={ICONS[viewer.kind]} />
  </span>
);

/** ブラウザではまだ描けないもの。 */
function Unshown({ viewer }: { viewer: Viewer }) {
  const text =
    viewer.kind === "other"
      ? "This is a Herdr app mod. It can't be shown in the browser."
      : viewer.kind === "git-graph"
        ? "Can't read the history: the space's folder is unknown."
        : viewer.kind === "changes"
          ? "Can't read the changes: the space's folder is unknown."
          : viewer.kind === "files"
            ? "Can't list the files: the space's folder is unknown."
            : !viewer.file
            ? "Opened from the command palette, so the layout doesn't record which file it is."
            : "This mod can't be shown in the browser yet.";
  return (
    <div class="state">
      <div class="box">
        <span>{text}</span>
      </div>
    </div>
  );
}

/** ← → で前後、+ - で拡大と縮小、0 でFit、1 で 1:1。アプリと同じ。 */
export function pressImageKey(model: ImageViewer, event: KeyboardEvent): void {
  if (event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
  const act = KEYS[event.key];
  if (!act) return;
  event.preventDefault();
  act(model);
}

const KEYS: Readonly<Record<string, (model: ImageViewer) => void>> = {
  ArrowRight: (model) => model.step(1),
  l: (model) => model.step(1),
  ArrowLeft: (model) => model.step(-1),
  h: (model) => model.step(-1),
  "+": (model) => model.zoomBy(ZOOM_STEP),
  "=": (model) => model.zoomBy(ZOOM_STEP),
  "-": (model) => model.zoomBy(1 / ZOOM_STEP),
  "0": (model) => model.zoomTo(null),
  "1": (model) => model.zoomTo(1),
};

/** 見出しの名前と、大きさと、ボタン。 */
export function ImageHead({ model }: { model: ImageViewer }) {
  const state = useStore(model.state);
  const { path, load, natural } = state;
  const drawn = load.kind === "read" && natural && natural !== "broken" ? natural : null;
  const facts = [shortFolder(path), drawn && `${drawn.width} x ${drawn.height}`, load.kind === "read" && formatBytes(load.bytes)];
  return (
    <>
      <span class="name">{path.slice(path.lastIndexOf("/") + 1)}</span>
      <small>{facts.filter(Boolean).join("　")}</small>
      <span class="tools">
        <Steps model={model} state={state} className="hb" />
        {drawn && (
          <>
            <span class="zooms">
              <button type="button" class="hb" aria-label="Zoom out" onClick={() => model.zoomBy(1 / ZOOM_STEP)}>
                −
              </button>
              <span class="hnum">{Math.round((scaleOf(state) ?? 1) * 100)}%</span>
              <button type="button" class="hb" aria-label="Zoom in" onClick={() => model.zoomBy(ZOOM_STEP)}>
                +
              </button>
            </span>
            <Fits model={model} state={state} className="hb" />
          </>
        )}
      </span>
    </>
  );
}

type ToolProps = { readonly model: ImageViewer; readonly state: ImageState; readonly className: string };

/** 前と次の画像。同じフォルダに 1 つしかなければ出さない。 */
function Steps({ model, state: { path, siblings }, className }: ToolProps) {
  if (siblings.length < 2) return null;
  return (
    <>
      <button type="button" class={className} aria-label="Previous image" onClick={() => model.step(-1)}>
        ←
      </button>
      <span class={className === "hb" ? "hnum" : "num"}>
        {siblings.indexOf(path) + 1} / {siblings.length}
      </span>
      <button type="button" class={className} aria-label="Next image" onClick={() => model.step(1)}>
        →
      </button>
    </>
  );
}

function Fits({ model, state: { zoom }, className }: ToolProps) {
  return (
    <>
      <button type="button" class={className} aria-pressed={zoom === null} onClick={() => model.zoomTo(null)}>
        Fit
      </button>
      <button type="button" class={className} aria-pressed={zoom === 1} onClick={() => model.zoomTo(1)}>
        1:1
      </button>
    </>
  );
}

/** 指で使う画面で、打つ先がビューアーのときの下の帯。files が開いたファイルは、そのビューアーの操作を出す。 */
export function ViewerKeys({ model }: { model: ViewerModel }) {
  const opened = useOpenedFile(model);
  const shown: ViewerModel = opened?.model ?? model;
  return shown.kind === "pdf" ? (
    <PdfKeys model={shown} />
  ) : shown.kind === "git-graph" ? (
    <GitGraphKeys model={shown} />
  ) : shown.kind === "changes" ? (
    <ChangesKeys model={shown} />
  ) : shown.kind === "files" ? (
    <FileTreeKeys model={shown} />
  ) : shown.kind === "markdown" ? (
    <MarkdownKeys model={shown} />
  ) : (
    <ImageKeys model={shown} />
  );
}

/** 指で使う画面の下の帯に、端末のキーの代わりに出す。決めたことの 7。 */
function ImageKeys({ model }: { model: ImageViewer }) {
  const state = useStore(model.state);
  const { load, natural } = state;
  const isDrawn = load.kind === "read" && natural !== null && natural !== "broken";
  // 読めなかった・やめた・描けない形のときは、操作が出ることはないので、何も出さない。
  const isReading = load.kind === "reading" || (load.kind === "read" && natural === null);
  return (
    <div class="keys viewer-keys" role="toolbar" aria-label="Viewer controls" onMouseDown={(event) => event.preventDefault()}>
      <div class="grow">
        <Steps model={model} state={state} className="" />
        {isDrawn && (
          <>
            <button type="button" aria-label="Zoom out" onClick={() => model.zoomBy(1 / ZOOM_STEP)}>
              −
            </button>
            <button type="button" aria-label="Zoom in" onClick={() => model.zoomBy(ZOOM_STEP)}>
              +
            </button>
            <Fits model={model} state={state} className="" />
          </>
        )}
        {isReading && <span class="num">Controls appear once it's loaded</span>}
      </div>
    </div>
  );
}

export function ImageBody({ model, machine }: { model: ImageViewer; machine: string }) {
  const state = useStore(model.state);
  useEffect(() => model.open(), [model]);
  const { load, natural, path } = state;
  if (load.kind === "read" && natural === "broken") {
    return <Problem text="This image format can't be shown in this browser." path={path} machine={machine} />;
  }
  if (load.kind === "read") return <Picture model={model} state={state} url={load.value} />;
  return <Loading load={load} path={path} machine={machine} retry={() => model.retry()} stop={() => model.stop()} />;
}

const PROBLEMS: Readonly<Record<LoadProblem, string>> = {
  missing: "The file doesn't exist.",
  folder: "It's a folder.",
  notFile: "It isn't a regular file.",
  denied: "No permission to read it.",
  tooBig: "Too big to read.",
  notText: "It isn't text.",
  notImage: "It isn't an image.",
  unsafeSvg: "This SVG couldn't be made safe to show.",
  changed: "The file changed while it was being read.",
  unreachable: "Can't reach the machine behind core.",
  failed: "The machine couldn't read it.",
  offline: "Not connected to the machine. It will reload once connected.",
};

/** 読めなかったわけを、人に見せる文にする。`maxBytes` は、その読みで許した大きさの上限。 */
export function problemText(problem: LoadProblem, maxBytes = MAX_READ_BYTES): string {
  return problem === "tooBig" ? `Over ${formatBytes(maxBytes)}, so it won't be read.` : PROBLEMS[problem];
}

type LoadingProps = {
  readonly load: Exclude<LoadState<unknown>, { kind: "read" }>;
  readonly path: AbsolutePath;
  readonly machine: string;
  readonly retry: () => void;
  readonly stop: () => void;
  /** そのビューアーが読む大きさの上限。 */
  readonly maxBytes?: number;
};

/** 読んでいる間と、読めなかったとき。 */
export function Loading({ load, path, machine, retry, stop, maxBytes = MAX_READ_BYTES }: LoadingProps) {
  if (load.kind === "failed") {
    return <Problem text={`Couldn't read it. ${problemText(load.problem, maxBytes)}`} path={path} machine={machine} retry={retry} />;
  }
  if (load.kind === "stopped") return <Problem text="Stopped reading." path={path} machine={machine} retry={retry} />;
  const { received, total } = load;
  return (
    <div class="state" role="status">
      <div class="box">
        <span>Reading{total !== null && ` ${formatBytes(received)} / ${formatBytes(total)}`}…</span>
        <progress value={received} max={total ?? undefined} />
        <button type="button" class="btn" onClick={stop}>
          Cancel
        </button>
      </div>
    </div>
  );
}

type ProblemProps = { readonly text: string; readonly path: AbsolutePath; readonly machine: string; readonly retry?: () => void };

export function Problem({ text, path, machine, retry }: ProblemProps) {
  return (
    <div class="state">
      <div class="box">
        <span class="err">{text}</span>
        <code>{path}</code>
        <span>Machine: {machine}</span>
        {retry && (
          <button type="button" class="btn" onClick={retry}>
            Read again
          </button>
        )}
      </div>
    </div>
  );
}

type PictureProps = { readonly model: ImageViewer; readonly state: ImageState; readonly url: string };

/** 画像を置き、はみ出したら縦横にスクロールする。倍率を変えても、押さえた点の下に、画像の同じ点が来る。 */
function Picture({ model, state, url }: PictureProps) {
  const scroller = useRef<HTMLDivElement>(null);
  const { natural, box } = state;
  const scale = scaleOf(state);
  const drawn = natural && natural !== "broken" ? natural : null;
  /** 描き直す前のスクロールの位置と倍率。描き直すと、ブラウザが縮めた広さに合わせて動かしてしまう。 */
  const before = useRef<{ scroll: Point; scale: number | null }>({ scroll: { x: 0, y: 0 }, scale: null });
  /** 次に倍率が変わったときに、押さえておく点。なければ真ん中。 */
  const anchor = useRef<Point | null>(null);

  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    const measure = () => model.measure({ width: element.clientWidth, height: element.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [model]);

  useLayoutEffect(() => {
    const element = scroller.current;
    const previous = before.current;
    if (!element || !drawn || !box || scale === null) return;
    if (previous.scale !== null && previous.scale !== scale) {
      const at = anchor.current ?? { x: box.width / 2, y: box.height / 2 };
      const next = keepPoint(drawn, box, previous.scale, scale, previous.scroll, at);
      element.scrollLeft = next.x;
      element.scrollTop = next.y;
    }
    anchor.current = null;
    before.current = { scroll: { x: element.scrollLeft, y: element.scrollTop }, scale };
  }, [scale, drawn, box]);

  /** `at` を押さえて、倍率を変える。 */
  const zoomAround = (at: Point, next: number) => {
    anchor.current = at;
    model.zoomTo(next);
  };
  usePinch(scroller, scale, zoomAround);

  const image = drawn && scale !== null ? sized(drawn, scale) : null;
  const canvas = image && box ? canvasOf(image, box) : null;
  return (
    <div
      class="picture"
      ref={scroller}
      onScroll={({ currentTarget }) => {
        before.current = { ...before.current, scroll: { x: currentTarget.scrollLeft, y: currentTarget.scrollTop } };
      }}
    >
      <div class="canvas" style={canvas ? { width: `${canvas.width}px`, height: `${canvas.height}px` } : undefined}>
        <img
          src={url}
          alt=""
          draggable={false}
          style={image ? { width: `${image.width}px`, height: `${image.height}px` } : { visibility: "hidden" }}
          onLoad={({ currentTarget }) => model.drawn(naturalOf(currentTarget))}
          onError={() => model.broken()}
        />
      </div>
    </div>
  );
}

/** 大きさを持たない SVG は、アプリと同じに 800 x 600 とみなす。 */
function naturalOf(image: HTMLImageElement): Size {
  return { width: image.naturalWidth || 800, height: image.naturalHeight || 600 };
}

/**
 * 2 本の指で拡大と縮小、Ctrl か Cmd を押しながらホイールでも拡大と縮小。1 本の指とホイールは、ふつうにスクロールする。
 * ページごと拡大されないように、止める。
 */
export function usePinch(scroller: { current: HTMLDivElement | null }, scale: number | null, zoomAround: (at: Point, next: number) => void): void {
  const latest = useRef({ scale, zoomAround });
  latest.current = { scale, zoomAround };
  useEffect(() => {
    const element = scroller.current;
    if (!element) return;
    let pinch: { distance: number; scale: number } | null = null;
    const pointOf = (x: number, y: number): Point => {
      const { left, top } = element.getBoundingClientRect();
      return { x: x - left, y: y - top };
    };
    const twoOf = ({ touches }: TouchEvent) => {
      const [a, b] = [touches[0], touches[1]];
      if (touches.length !== 2 || !a || !b) return null;
      return { distance: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY), at: pointOf((a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2) };
    };
    const start = (event: TouchEvent) => {
      const two = twoOf(event);
      const { scale } = latest.current;
      pinch = two && scale !== null && two.distance > 0 ? { distance: two.distance, scale } : null;
    };
    const move = (event: TouchEvent) => {
      const two = twoOf(event);
      if (!pinch || !two) return;
      event.preventDefault();
      latest.current.zoomAround(two.at, (pinch.scale * two.distance) / pinch.distance);
    };
    const end = (event: TouchEvent) => {
      if (event.touches.length < 2) pinch = null;
    };
    const wheel = (event: WheelEvent) => {
      const { scale } = latest.current;
      if (!(event.ctrlKey || event.metaKey) || scale === null) return;
      event.preventDefault();
      const delta = Math.max(-50, Math.min(50, event.deltaMode === WheelEvent.DOM_DELTA_LINE ? event.deltaY * 33 : event.deltaY));
      latest.current.zoomAround(pointOf(event.clientX, event.clientY), scale * Math.exp(-delta * 0.004));
    };
    const stopPageZoom = (event: Event) => event.preventDefault();
    const options = { passive: false };
    element.addEventListener("touchstart", start, options);
    element.addEventListener("touchmove", move, options);
    element.addEventListener("touchend", end);
    element.addEventListener("touchcancel", end);
    element.addEventListener("wheel", wheel, options);
    element.addEventListener("gesturestart", stopPageZoom, options);
    return () => {
      element.removeEventListener("touchstart", start);
      element.removeEventListener("touchmove", move);
      element.removeEventListener("touchend", end);
      element.removeEventListener("touchcancel", end);
      element.removeEventListener("wheel", wheel);
      element.removeEventListener("gesturestart", stopPageZoom);
    };
  }, []);
}

/** ホームは ~ にする。 */
export function shortFolder(path: AbsolutePath): string {
  return parentFolder(path).replace(/^\/(Users|home)\/[^/]+(?=\/|$)/, "~");
}

/** アプリの image-view と同じ書き方。 */
export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${Number((bytes / (1024 * 1024)).toFixed(1))} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}
