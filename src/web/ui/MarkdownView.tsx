import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { AbsolutePath } from "../../protocol/index.ts";
import type { LoadState } from "../file-load.ts";
import type { BuiltMarkdownDom } from "../markdown-dom.ts";
import { isMarpMarkdown } from "../markdown-frontmatter.ts";
import type { MarpDeck, SlideSize } from "../markdown-marp.ts";
import { MAX_MARKDOWN_BYTES, type MarkdownState, type MarkdownViewer } from "../markdown-viewer.ts";
import { useStore } from "../store.ts";

// md-preview の見出し、指で使う画面の帯、Shadow DOM の本文と Marp のスライド。
// markdown-it・DOMPurify・Mermaid・Marp は、必要な文書を開いたときにだけ読み込む。

function copyToClipboard(text: string): void {
  void navigator.clipboard?.writeText(text).catch(() => {});
}

function useCopyFlag(): readonly [copied: boolean, copy: (text: string) => void] {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );
  const copy = (text: string) => {
    copyToClipboard(text);
    setCopied(true);
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 1_500);
  };
  return [copied, copy];
}

type SlideToolProps = { readonly model: MarkdownViewer; readonly state: MarkdownState; readonly className: string };

/** Marp の前と次のスライド。1 枚しかなければ出さない。 */
function SlideSteps({ model, state: { slide, slideCount }, className }: SlideToolProps) {
  if (slideCount < 2) return null;
  return (
    <>
      <button type="button" class={className} aria-label="Previous slide" aria-disabled={slide <= 0} onClick={() => model.stepSlide(-1)}>
        ←
      </button>
      <span class={className === "hb" ? "hnum" : "num"} data-slide-counter="">
        {slide + 1} / {slideCount}
      </span>
      <button type="button" class={className} aria-label="Next slide" aria-disabled={slide >= slideCount - 1} onClick={() => model.stepSlide(1)}>
        →
      </button>
    </>
  );
}

/** Marp の見せ方の切り替え（1 枚ずつ / 縦に並べる）。 */
function SlideModes({ model, state: { marpMode }, className }: SlideToolProps) {
  return (
    <>
      <button
        type="button"
        class={className}
        aria-pressed={marpMode === "slides"}
        title="One slide at a time"
        onClick={() => model.setMarpMode("slides")}
      >
        Slides
      </button>
      <button
        type="button"
        class={className}
        aria-pressed={marpMode === "scroll"}
        title="Scroll through slides"
        onClick={() => model.setMarpMode("scroll")}
      >
        Scroll
      </button>
    </>
  );
}

/** Marp のスライド表示中のキー操作。通常の Markdown ではブラウザのスクロールに任せる。 */
export function pressMarkdownKey(model: MarkdownViewer, event: KeyboardEvent): void {
  if (event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
  const { slideCount, marpMode } = model.state.get();
  if (slideCount === 0) return;
  let acted = true;
  if (event.key === "ArrowRight" || event.key === "PageDown" || event.key === " ") model.stepSlide(1);
  else if (event.key === "ArrowLeft" || event.key === "PageUp") model.stepSlide(-1);
  else if (event.key === "ArrowDown" && marpMode === "slides") model.stepSlide(1);
  else if (event.key === "ArrowUp" && marpMode === "slides") model.stepSlide(-1);
  else if (event.key === "Home") model.goSlide(0);
  else if (event.key === "End") model.goSlide(slideCount - 1);
  else acted = false;
  if (acted) event.preventDefault();
}

type HeadProps = {
  readonly model: MarkdownViewer;
  readonly shortFolder: (path: AbsolutePath) => string;
  readonly formatBytes: (bytes: number) => string;
};

export function MarkdownHead({ model, shortFolder, formatBytes }: HeadProps) {
  const state = useStore(model.state);
  const { path, load, slideCount } = state;
  const [copied, copy] = useCopyFlag();
  const facts = [
    shortFolder(path),
    slideCount > 0 && `${slideCount} ${slideCount === 1 ? "slide" : "slides"}`,
    load.kind === "read" && formatBytes(load.bytes),
  ];
  return (
    <>
      <span class="name">{path.slice(path.lastIndexOf("/") + 1)}</span>
      <small>{facts.filter(Boolean).join("　")}</small>
      {load.kind === "read" && (
        <span class={slideCount > 0 ? "tools marp-tools" : "tools"}>
          {slideCount > 0 && (
            <>
              <SlideSteps model={model} state={state} className="hb" />
              <span class="modes">
                <SlideModes model={model} state={state} className="hb" />
              </span>
            </>
          )}
          <button type="button" class="hb" aria-label="Copy all" onClick={() => copy(load.value)}>
            {copied ? "Copied" : "Copy"}
          </button>
        </span>
      )}
    </>
  );
}

/** 指で使う画面の下の帯。Marp スライドでは前・次・切り替えを出し、ふつうの Markdown では全文コピーを出す。 */
export function MarkdownKeys({ model }: { model: MarkdownViewer }) {
  const state = useStore(model.state);
  const { load, slideCount } = state;
  const [copied, copy] = useCopyFlag();
  return (
    <div class="keys viewer-keys" role="toolbar" aria-label="Viewer controls" onMouseDown={(event) => event.preventDefault()}>
      <div class="grow">
        {load.kind !== "read" ? (
          <span class="num">Controls appear once it's loaded</span>
        ) : slideCount > 0 ? (
          <>
            <SlideSteps model={model} state={state} className="" />
            <SlideModes model={model} state={state} className="" />
            <button type="button" aria-label="Copy all" onClick={() => copy(load.value)}>
              {copied ? "Copied" : "Copy"}
            </button>
          </>
        ) : (
          <button type="button" aria-label="Copy all" onClick={() => copy(load.value)}>
            {copied ? "Copied" : "Copy all"}
          </button>
        )}
      </div>
    </div>
  );
}

export type FallbackProps = {
  readonly load: Exclude<LoadState<unknown>, { kind: "read" }>;
  readonly path: AbsolutePath;
  readonly retry: () => void;
  readonly stop: () => void;
  readonly maxBytes?: number;
};

type BodyProps = {
  readonly model: MarkdownViewer;
  readonly renderLoading: (props: FallbackProps) => ComponentChildren;
};

export function MarkdownBody({ model, renderLoading }: BodyProps) {
  const state = useStore(model.state);
  useEffect(() => model.open(), [model]);
  useEffect(() => model.watch(), [model]);
  const { load, path } = state;
  if (load.kind !== "read") {
    return <>{renderLoading({ load, path, retry: () => model.retry(), stop: () => model.stop(), maxBytes: MAX_MARKDOWN_BYTES })}</>;
  }
  if (isMarpMarkdown(load.value)) {
    return <MarpDocument model={model} text={load.value} state={state} />;
  }
  return <MarkdownDocument model={model} text={load.value} state={state} />;
}

type DocumentProps = {
  readonly model: MarkdownViewer;
  readonly text: string;
  readonly state: MarkdownState;
};

function MarkdownDocument({ model, text, state }: DocumentProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const builtRef = useRef<BuiltMarkdownDom | null>(null);
  const latestState = useRef(state);
  latestState.current = state;
  // 本文を組めなかったわけ。何も出ないままにせず、Marp や PDF と同じ形で出す。
  const [failed, setFailed] = useState<string | null>(null);

  useEffect(() => {
    model.setSlides(0);
  }, [model]);

  useEffect(() => {
    setFailed(null);
    const host = hostRef.current;
    if (!host) return;
    let cancelled = false;
    let built: BuiltMarkdownDom | null = null;

    void (async () => {
      // markdown-it と DOMPurify は、この文書を開いたときに読む。ログインが切れた・配ったファイルが入れ替わった・
      // 電波が切れたときは、ここで読めずに終わる。読めなかったことを出さないと、本文の場所が黒いままになる。
      let dom: typeof import("../markdown-dom.ts");
      try {
        dom = await import("../markdown-dom.ts");
      } catch {
        if (!cancelled) setFailed("Couldn't load the Markdown renderer. Reload the page.");
        return;
      }
      if (cancelled) return;
      try {
        const shadow = host.shadowRoot ?? host.attachShadow({ mode: "open" });
        if (shadow.adoptedStyleSheets.length === 0) {
          shadow.adoptedStyleSheets = [dom.markdownStyleSheet()];
        }
        built = dom.buildMarkdownDom({
          doc: host.ownerDocument,
          source: text,
          markdownPath: latestState.current.path,
          copyText: copyToClipboard,
          requestRemoteImage: (url) => model.loadRemoteImage(url),
        });
        builtRef.current = built;
        shadow.replaceChildren(built.article);
        for (const imagePath of built.localImagePaths) {
          model.requestLocalImage(imagePath);
        }
        built.updateImages(latestState.current.localImages, latestState.current.remoteImages);
      } catch (error) {
        if (!cancelled) setFailed(`Couldn't show this Markdown. ${String(error)}`);
      }
    })();

    return () => {
      cancelled = true;
      if (builtRef.current === built) builtRef.current = null;
      built?.dispose();
    };
  }, [model, text, state.path]);

  useEffect(() => {
    builtRef.current?.updateImages(state.localImages, state.remoteImages);
  }, [state.localImages, state.remoteImages]);

  return (
    <div class="markdown-scroll">
      <div class="markdown-host" ref={hostRef} />
      {failed !== null && (
        <div class="state">
          <div class="box">
            <span class="err">{failed}</span>
          </div>
        </div>
      )}
    </div>
  );
}

type MarpViewState =
  | { readonly kind: "rendering" }
  | { readonly kind: "ready"; readonly deck: MarpDeck }
  | { readonly kind: "failed"; readonly reason: string };

/** Marp スライドを `sandbox` の iframe（`srcdoc`）で描く。 */
function MarpDocument({ model, text, state }: DocumentProps) {
  const [rendered, setRendered] = useState<MarpViewState>({ kind: "rendering" });

  useEffect(() => {
    let cancelled = false;
    void import("../markdown-marp.ts")
      .then(({ renderMarpDeck }) => renderMarpDeck(text))
      .then(
        (result) => {
          if (cancelled) return;
          if (result.ok) {
            setRendered({ kind: "ready", deck: result.deck });
            model.setSlides(result.deck.slides.length);
          } else {
            setRendered({ kind: "failed", reason: result.reason });
            model.setSlides(0);
          }
        },
        () => {
          if (cancelled) return;
          setRendered({ kind: "failed", reason: "Couldn't load the Marp renderer." });
          model.setSlides(0);
        },
      );
    return () => {
      cancelled = true;
    };
  }, [model, text]);

  if (rendered.kind === "rendering") {
    return (
      <div class="state" role="status">
        <div class="box">
          <span>Rendering slides…</span>
          <progress />
        </div>
      </div>
    );
  }
  if (rendered.kind === "failed") {
    return (
      <div class="state">
        <div class="box">
          <span class="err">Couldn't render Marp slides. {rendered.reason}</span>
        </div>
      </div>
    );
  }
  const { deck } = rendered;
  if (deck.slides.length === 0) {
    return (
      <div class="state">
        <div class="box">
          <span>No slides.</span>
        </div>
      </div>
    );
  }

  return (
    <div class="marp-view" data-marp-mode={state.marpMode}>
      {deck.truncated && (
        <div class="marp-notice" role="status">
          Showing first {deck.slides.length} of {deck.totalSlides} slides.
        </div>
      )}
      {state.marpMode === "slides" ? (
        <MarpSingleSlide deck={deck} slide={Math.min(state.slide, deck.slides.length - 1)} />
      ) : (
        <MarpScrollDeck model={model} deck={deck} jump={state.slideJump} />
      )}
    </div>
  );
}

/** 1 枚ずつ見せる画面。コンテナに収まる最大サイズで、縦横比を保って中央に置く。 */
function MarpSingleSlide({ deck, slide }: { readonly deck: MarpDeck; readonly slide: number }) {
  const stageRef = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState<SlideSize | null>(null);

  useLayoutEffect(() => {
    const element = stageRef.current;
    if (!element) return;
    const measure = () => {
      const next = { width: element.clientWidth, height: element.clientHeight };
      setBox((prev) => (prev?.width === next.width && prev.height === next.height ? prev : next));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const pad = box && box.width < 500 ? 12 : 24;
  const fitted = box ? fitSlide(box, deck.size, pad) : null;
  const srcdoc = deck.slides[slide] ?? "";

  return (
    <div class="marp-stage" ref={stageRef}>
      <div
        class="marp-frame"
        data-slide={slide + 1}
        style={
          fitted
            ? { width: `${fitted.width}px`, height: `${fitted.height}px` }
            : { aspectRatio: `${deck.size.width} / ${deck.size.height}`, width: "100%" }
        }
      >
        <iframe
          class="marp-iframe"
          sandbox=""
          srcDoc={srcdoc}
          title={`Slide ${slide + 1} of ${deck.slides.length}`}
          tabIndex={-1}
        />
      </div>
    </div>
  );
}

const SCROLL_GAP = 16;
const SCROLL_CAPTION = 22;

/** 縦に並べてスクロールする画面。見えている付近のスライドだけ iframe を描く。 */
function MarpScrollDeck({
  model,
  deck,
  jump,
}: {
  readonly model: MarkdownViewer;
  readonly deck: MarpDeck;
  readonly jump: MarkdownState["slideJump"];
}) {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState<SlideSize | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const lastJump = useRef<MarkdownState["slideJump"]>(null);

  useLayoutEffect(() => {
    const element = scrollerRef.current;
    if (!element) return;
    const measure = () => {
      const next = { width: element.clientWidth, height: element.clientHeight };
      setBox((prev) => (prev?.width === next.width && prev.height === next.height ? prev : next));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const padX = box && box.width < 500 ? 12 : 28;
  const padY = 16;
  const slideWidth = box ? Math.max(200, Math.min(1280, box.width - padX * 2)) : 640;
  const slideHeight = Math.max(100, Math.round((slideWidth * deck.size.height) / deck.size.width));
  const stride = slideHeight + SCROLL_CAPTION + SCROLL_GAP;

  useLayoutEffect(() => {
    const element = scrollerRef.current;
    if (!element || !jump || jump === lastJump.current) return;
    lastJump.current = jump;
    const targetTop = Math.max(0, padY + jump.slide * stride - 8);
    element.scrollTop = targetTop;
    setScrollTop(element.scrollTop);
  }, [jump, stride]);

  const viewHeight = box?.height ?? 800;
  const minY = scrollTop - viewHeight;
  const maxY = scrollTop + viewHeight * 2;

  return (
    <div
      class="marp-scroll"
      ref={scrollerRef}
      onScroll={({ currentTarget }) => {
        const y = currentTarget.scrollTop;
        setScrollTop(y);
        const currentIndex = Math.max(0, Math.min(deck.slides.length - 1, Math.floor((y + viewHeight * 0.25) / stride)));
        model.atSlide(currentIndex);
      }}
    >
      <div class="marp-list" style={{ padding: `${padY}px ${padX}px`, gap: `${SCROLL_GAP}px` }}>
        {deck.slides.map((srcdoc, index) => {
          const itemTop = padY + index * stride;
          const itemBottom = itemTop + slideHeight + SCROLL_CAPTION;
          const visible = itemBottom >= minY && itemTop <= maxY;
          return (
            <div class="marp-item" key={index} data-slide={index + 1}>
              <div class="marp-frame" style={{ width: `${slideWidth}px`, height: `${slideHeight}px` }}>
                {visible && (
                  <iframe
                    class="marp-iframe"
                    sandbox=""
                    srcDoc={srcdoc}
                    title={`Slide ${index + 1} of ${deck.slides.length}`}
                    tabIndex={-1}
                  />
                )}
              </div>
              <span class="marp-caption">
                {index + 1} / {deck.slides.length}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** コンテナの大きさに、余白を除いてスライドの縦横比のまま収まる最大の幅と高さを返す。 */
function fitSlide(box: SlideSize, slide: SlideSize, pad: number): SlideSize {
  const availW = Math.max(120, box.width - pad * 2);
  const availH = Math.max(80, box.height - pad * 2);
  const scale = Math.min(availW / slide.width, availH / slide.height);
  return {
    width: Math.max(1, Math.floor(slide.width * scale)),
    height: Math.max(1, Math.floor(slide.height * scale)),
  };
}
