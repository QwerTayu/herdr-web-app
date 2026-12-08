import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { AbsolutePath } from "../../protocol/index.ts";
import type { LoadState } from "../file-load.ts";
import type { BuiltMarkdownDom } from "../markdown-dom.ts";
import { MAX_MARKDOWN_BYTES, type MarkdownState, type MarkdownViewer } from "../markdown-viewer.ts";
import { useStore } from "../store.ts";

// md-preview の見出し、指で使う画面の帯、Shadow DOM の本文。
// markdown-it と DOMPurify は、本文を初めて描くときに読み込む。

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

type HeadProps = {
  readonly model: MarkdownViewer;
  readonly shortFolder: (path: AbsolutePath) => string;
  readonly formatBytes: (bytes: number) => string;
};

export function MarkdownHead({ model, shortFolder, formatBytes }: HeadProps) {
  const { path, load } = useStore(model.state);
  const [copied, copy] = useCopyFlag();
  const facts = [shortFolder(path), load.kind === "read" && formatBytes(load.bytes)];
  return (
    <>
      <span class="name">{path.slice(path.lastIndexOf("/") + 1)}</span>
      <small>{facts.filter(Boolean).join("　")}</small>
      {load.kind === "read" && (
        <span class="tools">
          <button type="button" class="hb" aria-label="Copy all" onClick={() => copy(load.value)}>
            {copied ? "Copied" : "Copy"}
          </button>
        </span>
      )}
    </>
  );
}

/** 指で使う画面の下の帯。 */
export function MarkdownKeys({ model }: { model: MarkdownViewer }) {
  const { load } = useStore(model.state);
  const [copied, copy] = useCopyFlag();
  return (
    <div class="keys viewer-keys" role="toolbar" aria-label="Viewer controls" onMouseDown={(event) => event.preventDefault()}>
      <div class="grow">
        {load.kind === "read" ? (
          <button type="button" aria-label="Copy all" onClick={() => copy(load.value)}>
            {copied ? "Copied" : "Copy all"}
          </button>
        ) : (
          <span class="num">Controls appear once it's loaded</span>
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

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let cancelled = false;
    let built: BuiltMarkdownDom | null = null;

    void import("../markdown-dom.ts").then((dom) => {
      if (cancelled) return;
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
    });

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
    </div>
  );
}
