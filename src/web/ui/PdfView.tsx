import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { fileName } from "../../protocol/index.ts";
import type { Point, Size } from "../image-viewer.ts";
import type { Drawing, OpenProblem, PdfDocument, TextDrawing } from "../pdf.ts";
import {
  jumpTop,
  keepPagePoint,
  type Layout,
  layoutOf,
  type Placed,
  type PdfProblem,
  type PdfState,
  type PdfViewer,
  pageCount,
  pagesIn,
  topPage,
  ZOOM_STEP,
} from "../pdf-viewer.ts";
import { useStore } from "../store.ts";
import { formatBytes, Loading, Problem, shortFolder, usePinch } from "./ViewerView.tsx";

// Herdr アプリの pdf-view の場所の中身。見出し、ページ、指で使う画面の下の帯、キー。

/** 拡大や縮小、スクロールが落ち着いてから描く。2 本の指で拡大している間に、何度も描き直さない。 */
const DRAW_DELAY_MS = 120;

const OPEN_PROBLEMS: Readonly<Record<OpenProblem, string>> = {
  notPdf: "Can't read it as a PDF. It's damaged or not a PDF.",
  password: "Password-protected PDFs can't be opened.",
  noEngine: "Couldn't load the PDF renderer. Reload the page.",
};

const isOpenProblem = (problem: PdfProblem): problem is OpenProblem => Object.hasOwn(OPEN_PROBLEMS, problem);

/** 見出しの名前、ページ数、ボタン。 */
export function PdfHead({ model }: { model: PdfViewer }) {
  const state = useStore(model.state);
  const { path, body, refresh } = state;
  const count = pageCount(state);
  // 読み直していることは、フォルダの名前で隠れないように、先に出す。
  const facts = [
    refresh && refresh.kind !== "failed" && `Reloading${refresh.kind === "reading" && refresh.total ? ` ${Math.floor((refresh.received / refresh.total) * 100)}%` : ""}…`,
    shortFolder(path),
    count > 0 && `${count} ${count === 1 ? "page" : "pages"}`,
    body.kind === "shown" && formatBytes(body.bytes),
  ];
  return (
    <>
      <span class="name">{fileName(path)}</span>
      <small>{facts.filter(Boolean).join("　")}</small>
      {count > 0 && (
        <span class="tools pdf-tools">
          <Steps model={model} state={state} className="hb" />
          <span class="modes">
            <Modes model={model} state={state} className="hb" />
          </span>
          <span class="zooms">
            <button type="button" class="hb" aria-label="Zoom out" onClick={() => model.zoomBy(1 / ZOOM_STEP)}>
              −
            </button>
            <span class="hnum">{Math.round(state.zoom * 100)}%</span>
            <button type="button" class="hb" aria-label="Zoom in" onClick={() => model.zoomBy(ZOOM_STEP)}>
              +
            </button>
          </span>
          <Fit model={model} state={state} className="hb" />
        </span>
      )}
    </>
  );
}

type ToolProps = { readonly model: PdfViewer; readonly state: PdfState; readonly className: string };

/** 前と次のページ。1 ページしかなければ出さない。 */
function Steps({ model, state, className }: ToolProps) {
  const count = pageCount(state);
  if (count < 2) return null;
  return (
    <>
      <button type="button" class={className} aria-label="Previous page" onClick={() => model.step(-1)}>
        ←
      </button>
      <span class={className === "hb" ? "hnum" : "num"}>
        {state.page + 1} / {count}
      </span>
      <button type="button" class={className} aria-label="Next page" onClick={() => model.step(1)}>
        →
      </button>
    </>
  );
}

function Modes({ model, state: { mode }, className }: ToolProps) {
  return (
    <>
      <button type="button" class={className} aria-pressed={mode === "scroll"} title="Scroll through pages" onClick={() => model.setMode("scroll")}>
        Scroll
      </button>
      <button type="button" class={className} aria-pressed={mode === "pages"} title="One page at a time" onClick={() => model.setMode("pages")}>
        Pages
      </button>
    </>
  );
}

/** 倍率 1。縦に続けて見るときは幅に、1 ページずつ見るときはページ全体に合わせる。 */
function Fit({ model, state: { zoom, mode }, className }: ToolProps) {
  return (
    <button
      type="button"
      class={className}
      aria-pressed={zoom === 1}
      title={mode === "scroll" ? "Fit to width" : "Fit whole page"}
      onClick={() => model.zoomTo(1)}
    >
      Fit
    </button>
  );
}

/** 指で使う画面の下の帯に、端末のキーの代わりに出す。拡大と縮小は 2 本の指で。決めたことの 7。 */
export function PdfKeys({ model }: { model: PdfViewer }) {
  const state = useStore(model.state);
  return (
    <div class="keys viewer-keys" role="toolbar" aria-label="Viewer controls" onMouseDown={(event) => event.preventDefault()}>
      <div class="grow">
        {pageCount(state) > 0 ? (
          <>
            <Steps model={model} state={state} className="" />
            <Modes model={model} state={state} className="" />
            <Fit model={model} state={state} className="" />
          </>
        ) : (
          <span class="num">Controls appear once it's loaded</span>
        )}
      </div>
    </div>
  );
}

type Act = (model: PdfViewer, state: PdfState) => void;
const next: Act = (model) => model.step(1);
const previous: Act = (model) => model.step(-1);
/** アプリと同じキー。上と下の矢印は、1 ページずつ見るときだけページを移る。 */
const KEYS: Readonly<Record<string, Act>> = {
  ArrowRight: next,
  " ": next,
  PageDown: next,
  ArrowLeft: previous,
  PageUp: previous,
  Home: (model) => model.go(0),
  End: (model, state) => model.go(pageCount(state) - 1),
  "+": (model) => model.zoomBy(ZOOM_STEP),
  "=": (model) => model.zoomBy(ZOOM_STEP),
  "-": (model) => model.zoomBy(1 / ZOOM_STEP),
  "0": (model) => model.zoomTo(1),
};
const PAGE_KEYS: Readonly<Record<string, Act>> = { ArrowDown: next, ArrowUp: previous };

export function pressPdfKey(model: PdfViewer, event: KeyboardEvent): void {
  if (event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
  const state = model.state.get();
  const act = KEYS[event.key] ?? (state.mode === "pages" ? PAGE_KEYS[event.key] : undefined);
  if (!act || pageCount(state) === 0) return;
  event.preventDefault();
  act(model, state);
}

export function PdfBody({ model, machine }: { model: PdfViewer; machine: string }) {
  const state = useStore(model.state);
  useEffect(() => model.open(), [model]);
  // 見えている間だけ、書き換わったかを見る。端末に替えて見えなくなったら、止める。
  useEffect(() => model.watch(), [model]);
  const { body, path } = state;
  const retry = () => model.retry();
  if (body.kind === "shown") return <Pages model={model} state={state} document={body.document} />;
  if (body.kind === "opening") {
    return (
      <div class="state" role="status">
        <div class="box">
          <span>Opening PDF…</span>
          <progress />
        </div>
      </div>
    );
  }
  const stop = () => model.stop();
  if (body.kind === "failed") {
    const { problem } = body;
    if (isOpenProblem(problem)) return <Problem text={`Couldn't open it. ${OPEN_PROBLEMS[problem]}`} path={path} machine={machine} retry={retry} />;
    return <Loading load={{ kind: "failed", problem }} path={path} machine={machine} retry={retry} stop={stop} />;
  }
  return <Loading load={body} path={path} machine={machine} retry={retry} stop={stop} />;
}

type PagesProps = { readonly model: PdfViewer; readonly state: PdfState; readonly document: PdfDocument };

/**
 * ページを置き、はみ出したら縦横にスクロールする。見えているページと、その上下の半画面にあるページだけを描く。
 * 拡大や縮小、置く場所の大きさが変わっても、押さえた点（なければ真ん中）の下に、同じページの同じ点が来る。
 */
function Pages({ model, state, document }: PagesProps) {
  const scroller = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState<Size | null>(null);
  const [scroll, setScroll] = useState<Point>({ x: 0, y: 0 });
  const { mode, page, zoom, jump, refresh } = state;
  // 縦に続けて見るときは、今のページが変わっても、置き方は変わらない。
  const placedPage = mode === "pages" ? page : 0;
  const layout = useMemo(() => box && layoutOf(document.sizes, mode, placedPage, zoom, box), [document, mode, placedPage, zoom, box]);
  /** 前に置いたときの置き方と、スクロールの位置。 */
  const before = useRef<{ layout: Layout; scroll: Point; jump: PdfState["jump"] } | null>(null);
  /** 次に倍率が変わったときに、押さえておく点。なければ真ん中。 */
  const anchor = useRef<Point | null>(null);

  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    const measure = () => {
      const next = { width: element.clientWidth, height: element.clientHeight };
      setBox((previous) => (previous?.width === next.width && previous.height === next.height ? previous : next));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element || !layout) return;
    const previous = before.current;
    if (previous && jump !== previous.jump && jump) {
      element.scrollTop = mode === "scroll" ? jumpTop(layout, jump.page) : 0;
    } else if (previous && previous.layout !== layout) {
      const at = anchor.current ?? { x: element.clientWidth / 2, y: element.clientHeight / 2 };
      const next = keepPagePoint(previous.layout, layout, previous.scroll, at);
      element.scrollLeft = next.x;
      element.scrollTop = next.y;
    }
    anchor.current = null;
    const now = { x: element.scrollLeft, y: element.scrollTop };
    before.current = { layout, scroll: now, jump };
    setScroll(now);
  }, [layout, jump]);

  // 縦に続けて見ているときは、いちばん上に出ているページを、今のページにする。
  useEffect(() => {
    if (mode === "scroll" && layout && box) model.at(topPage(layout, scroll.y, box.height));
  }, [model, mode, layout, box, scroll]);

  usePinch(scroller, zoom, (at, next) => {
    anchor.current = at;
    model.zoomTo(next);
  });

  const shown = layout && box ? pagesIn(layout, scroll.y - box.height / 2, box.height * 2) : [];
  return (
    <>
      {refresh?.kind === "failed" && (
        <div class="pdf-notice" role="status">
          <span>
            Couldn't reload the changed file.
            {isOpenProblem(refresh.problem) ? OPEN_PROBLEMS[refresh.problem] : "The machine couldn't read it."}
          </span>
          <button type="button" class="hb" onClick={() => model.retry()}>
            Read again
          </button>
        </div>
      )}
      <div
        class="pdf"
        ref={scroller}
        onScroll={({ currentTarget }) => {
          const now = { x: currentTarget.scrollLeft, y: currentTarget.scrollTop };
          if (before.current) before.current = { ...before.current, scroll: now };
          setScroll(now);
        }}
      >
        <div class="paper" style={layout ? { width: `${layout.width}px`, height: `${layout.height}px` } : undefined}>
          {shown.map((placed) => (
            <PageView key={placed.index} document={document} placed={placed} />
          ))}
        </div>
      </div>
    </>
  );
}

/**
 * ページ 1 つ。描けるまで、番号を出す。描き直す間は、前に描いたものを引き伸ばして出したままにする。
 * 上に、文字を透明に置いた層を重ねて、文字を選べるようにする。置けなくても、ページは見せる。
 */
function PageView({ document, placed: { index, left, top, width, height } }: { document: PdfDocument; placed: Placed }) {
  const holder = useRef<HTMLDivElement>(null);
  const texts = useRef<HTMLDivElement>(null);
  const [broken, setBroken] = useState(false);
  const latest = useRef(document);
  latest.current = document;

  useEffect(() => {
    let drawing: Drawing | null = null;
    let text: TextDrawing | null = null;
    const timer = setTimeout(() => {
      text = document.drawText(index, width);
      text.layer.then(
        (layer) => {
          const element = texts.current;
          if (!layer || !element) return;
          element.replaceChildren(layer);
        },
        () => {},
      );
      drawing = document.draw(index, width, devicePixelRatio);
      drawing.canvas.then(
        (canvas) => {
          const element = holder.current;
          if (!canvas || !element) return;
          release(element);
          element.append(canvas);
          setBroken(false);
        },
        () => setBroken(true),
      );
    }, DRAW_DELAY_MS);
    return () => {
      clearTimeout(timer);
      drawing?.cancel();
      text?.cancel();
    };
  }, [document, index, width]);

  // 見えなくなったら、描いたものを捨てる。iPhone の Safari は、canvas の大きさを 0 にしないと、すぐには放さない。
  useEffect(
    () => () => {
      if (holder.current) release(holder.current);
      latest.current.forget(index);
    },
    [],
  );

  return (
    <div class="page" data-page={index + 1} style={{ left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px` }}>
      <span class="number">{broken ? `Couldn't draw page ${index + 1}` : index + 1}</span>
      <div class="drawn" ref={holder} />
      {/* 選び始めたら、文字のない所に出ても選択が飛ばないように、受けを広げる（pdf.js のビューアーと同じ）。 */}
      <div class="texts" ref={texts} onPointerDown={selecting(true)} onPointerUp={selecting(false)} onPointerCancel={selecting(false)} />
    </div>
  );
}

const selecting = (on: boolean) => (event: PointerEvent) => {
  (event.currentTarget as HTMLElement).querySelector(".textLayer")?.classList.toggle("selecting", on);
};

function release(holder: HTMLElement): void {
  for (const canvas of holder.querySelectorAll("canvas")) {
    canvas.width = 0;
    canvas.height = 0;
    canvas.remove();
  }
}
