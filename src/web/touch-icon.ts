import inlined from "./apple-touch-icon.png?inline";

/**
 * iOS は、ホーム画面に足すときに、Cookie を付けずにアイコンを取りに行く。Access の内側からは取れず、アイコンが頭文字になる。
 * 取りに行かずに済むように、リンクに中身を入れる。ほかのブラウザでは入れない。スマートフォンの Chrome が読んで、
 * Content-Security-Policy に止められるため。
 */
export function inlineTouchIcon(): void {
  if (!("standalone" in navigator)) return;
  const link = document.querySelector<HTMLLinkElement>('link[rel="apple-touch-icon"]');
  if (link) link.href = inlined;
}
