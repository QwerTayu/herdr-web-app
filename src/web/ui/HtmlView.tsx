import "../file-tree.css";
import "../git-graph.css";
import { useEffect, useMemo } from "preact/hooks";
import { MAX_PREVIEW_BYTES, MAX_PREVIEW_CHARS } from "../file-tree.ts";
import { htmlFrameDocument } from "../html-frame.ts";
import type { HtmlMode, HtmlViewer } from "../html-viewer.ts";
import { useStore } from "../store.ts";
import { CodeLines } from "./FileTreeView.tsx";
import { formatBytes, Loading, shortFolder } from "./ViewerView.tsx";

// HTML のファイルのビューアー。見出し（広い画面）か下の帯（指で使う画面）で、描いた見た目と文字を替える。

const MODES: readonly { readonly mode: HtmlMode; readonly label: string }[] = [
  { mode: "preview", label: "Preview" },
  { mode: "source", label: "Source" },
];

function Modes({ model, className }: { readonly model: HtmlViewer; readonly className: string }) {
  const { mode } = useStore(model.state);
  return (
    <span class="html-modes" role="group" aria-label="Show as">
      {MODES.map((each) => (
        <button key={each.mode} type="button" class={className} aria-pressed={mode === each.mode} onClick={() => model.show(each.mode)}>
          {each.label}
        </button>
      ))}
    </span>
  );
}

export function HtmlHead({ model }: { readonly model: HtmlViewer }) {
  const { path, load } = useStore(model.state);
  const facts = [shortFolder(path), load.kind === "read" && formatBytes(load.bytes)];
  return (
    <>
      <span class="name">{path.slice(path.lastIndexOf("/") + 1)}</span>
      <small>{facts.filter(Boolean).join("　")}</small>
      <span class="tools">
        <Modes model={model} className="hb" />
      </span>
    </>
  );
}

/** 指で使う画面の下の帯。 */
export function HtmlKeys({ model }: { readonly model: HtmlViewer }) {
  return (
    <div class="keys viewer-keys" role="toolbar" aria-label="Viewer controls" onMouseDown={(event) => event.preventDefault()}>
      <div class="grow">
        <Modes model={model} className="" />
      </div>
    </div>
  );
}

export function HtmlBody({ model, machine }: { readonly model: HtmlViewer; readonly machine: string }) {
  const { path, load, mode, lines } = useStore(model.state);
  useEffect(() => model.open(), [model]);
  const text = load.kind === "read" ? load.value.text : null;
  const frame = useMemo(() => (text === null ? null : htmlFrameDocument(text)), [text]);
  if (load.kind !== "read") {
    return <Loading load={load} path={path} machine={machine} retry={() => model.retry()} stop={() => model.stop()} maxBytes={MAX_PREVIEW_BYTES} />;
  }
  const cut = load.value.cut && <div class="git-note">Showing the first {MAX_PREVIEW_CHARS.toLocaleString("en")} characters</div>;
  if (mode === "source") {
    return (
      <div class="file-preview">
        <pre class="file-code">{lines ? <CodeLines lines={lines} /> : load.value.text}</pre>
        {cut}
      </div>
    );
  }
  return (
    <div class="html-preview">
      <div class="git-note">Scripts, images and linked files (CSS, fonts) aren't loaded. Links can't be followed.</div>
      {cut}
      <iframe class="html-frame" title={path.slice(path.lastIndexOf("/") + 1)} sandbox="" referrerpolicy="no-referrer" srcdoc={frame ?? ""} />
    </div>
  );
}
