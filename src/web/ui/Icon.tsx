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
  agent: "M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6L5.6 18.4",
  zoom: "M14 4h6v6M20 4l-7 7M10 20H4v-6M4 20l7-7",
  unzoom: "M20 10h-6V4M14 10l7-7M4 14h6v6M10 14l-7 7",
  /** mod のビューアー。 */
  image: "M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM3 16l5-5 4 4 3-3 6 6M9 8.5h.01",
  markdown: "M3 6h18a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1zM5.5 15V9l3 3.5 3-3.5v6M17 9v6M14.5 12.5 17 15l2.5-2.5",
  pdf: "M6 2.5h8l5 5v14H6zM14 2.5v5h5M9 12h7M9 15h7M9 18h4",
  git: "M9 5a2 2 0 1 1-4 0 2 2 0 1 1 4 0zM9 19a2 2 0 1 1-4 0 2 2 0 1 1 4 0zM19 8a2 2 0 1 1-4 0 2 2 0 1 1 4 0zM7 7v10M17 10c0 4-10 3-10 7",
  mod: "M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z",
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
