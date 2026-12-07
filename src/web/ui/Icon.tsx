const PATHS = {
  up: "M6 15l6-6 6 6",
  down: "M6 9l6 6 6-6",
  left: "M15 6l-6 6 6 6",
  right: "M9 6l6 6-6 6",
  arrows: "M12 3v18M3 12h18M9 6l3-3 3 3M9 18l3 3 3-3M6 9l-3 3 3 3M18 9l3 3-3 3",
  shift: "M12 4l8 8h-4v7H8v-7H4z",
  enter: "M20 5v6a3 3 0 0 1-3 3H5M9 10l-4 4 4 4",
  keyboard:
    "M4 6h16a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2zM6 10h.01M10 10h.01M14 10h.01M18 10h.01M8 14h8",
  /** 出ているキーボードを、下げる。 */
  hideKeyboard:
    "M4 3h16a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM6 7h.01M10 7h.01M14 7h.01M18 7h.01M8 11h8M9 19l3 2.5 3-2.5",
  file: "M20 11.5l-8.3 8.3a5.2 5.2 0 0 1-7.4-7.4L12.9 3.8a3.5 3.5 0 0 1 5 5l-8.4 8.4a1.7 1.7 0 0 1-2.5-2.5l7.7-7.6",
  paste:
    "M9 4.5h6v3H9zM9 6H6.5a1.5 1.5 0 0 0-1.5 1.5V19a1.5 1.5 0 0 0 1.5 1.5h11a1.5 1.5 0 0 0 1.5-1.5V7.5A1.5 1.5 0 0 0 17.5 6H15M9 12h6M9 16h4",
  write: "M12 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-6M18.5 3.5a2 2 0 0 1 3 3L13 15l-4 1 1-4z",
  terminal: "M4 7l5 5-5 5M12 18h8",
  zoom: "M14 4h6v6M20 4l-7 7M10 20H4v-6M4 20l7-7",
  unzoom: "M20 10h-6V4M14 10l7-7M4 14h6v6M10 14l-7 7",
  /** 新しく作る。 */
  plus: "M12 5v14M5 12h14",
  /** git のブランチ。 */
  branch: "M7 4.5a1.8 1.8 0 1 0 0 3.6 1.8 1.8 0 0 0 0-3.6zM7 16a1.8 1.8 0 1 0 0 3.6 1.8 1.8 0 0 0 0-3.6zM17.5 7.5a1.8 1.8 0 1 0 0 3.6 1.8 1.8 0 0 0 0-3.6zM7 8.1V16M17.5 11.1c0 3.8-4.3 4.4-10.5 5",
  /** 並んだもの。 */
  list: "M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01",
} as const;

export type IconName = keyof typeof PATHS;

/** 線だけの絵。意味は、置いたボタンの名前が伝える。 */
export function Icon({ name }: { name: IconName }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d={PATHS[name]} />
    </svg>
  );
}
