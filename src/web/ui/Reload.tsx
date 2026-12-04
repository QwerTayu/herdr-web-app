/** アプリとして開いているときだけ見える（style.css）。ブラウザの帯がないので、ほかにページを読み直す方法がない。 */
export function Reload() {
  return (
    <button type="button" class="reload" onClick={() => location.reload()}>
      読み直す
    </button>
  );
}
