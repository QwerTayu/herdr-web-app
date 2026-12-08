/** アプリとして開いているときだけ見える（style.css）。ブラウザの帯がないので、ほかにページをReload方法がない。 */
export function Reload() {
  return (
    <button type="button" class="reload" onClick={() => location.reload()}>
      Reload
    </button>
  );
}
