import { decodeBase64 } from "../protocol/index.ts";
import { type KittyCommand, kittyNumber, MAX_KITTY_BYTES } from "./kitty.ts";

const MAX_IMAGES = 64;
const MAX_BYTES = 256 * 1024 * 1024;

/** 0 なら、まだ置いていないか、置き方を消した。 */
type Placement = { cols: number; rows: number };
type Source = { data: Blob | ImageData; bytes: number };
type Entry = Placement & {
  bitmap: ImageBitmap | null;
  source: Blob | ImageData | null;
  bytes: number;
};

/** 先に展開後の大きさを調べる。小さな PNG でも、開くと置き場に入りきらないことがある。 */
function sourceOf({ control, payload }: KittyCommand): Source | null {
  if (!payload || control.has("o") || (control.get("t") ?? "d") !== "d") return null;
  const format = control.get("f") ?? "32";
  const data = decodeBase64(payload);
  if (format === "100") {
    if (data.length < 24 || String.fromCharCode(...data.subarray(0, 8)) !== "\x89PNG\r\n\x1a\n") return null;
    const head = new DataView(data.buffer, data.byteOffset, data.byteLength);
    if (head.getUint32(8) !== 13 || head.getUint32(12) !== 0x49484452) return null; // IHDR
    const bytes = head.getUint32(16) * head.getUint32(20) * 4;
    if (!bytes || bytes > MAX_BYTES) return null;
    return { data: new Blob([data.slice()], { type: "image/png" }), bytes };
  }

  if (format !== "24" && format !== "32") return null;
  const width = kittyNumber(control.get("s"));
  const height = kittyNumber(control.get("v"));
  const pixels = width * height;
  if (pixels * (format === "24" ? 3 : 4) !== data.length) return null;
  const image = new ImageData(width, height);
  if (format === "32") image.data.set(data);
  else {
    for (let from = 0, to = 0; from < data.length; from += 3, to += 4) {
      image.data[to] = data[from]!;
      image.data[to + 1] = data[from + 1]!;
      image.data[to + 2] = data[from + 2]!;
      image.data[to + 3] = 255;
    }
  }
  return { data: image, bytes: pixels * 4 };
}

function placement({ control }: KittyCommand): Placement {
  return { cols: kittyNumber(control.get("c")), rows: kittyNumber(control.get("r")) };
}

/** 1 つの画面の画像。受け取った順に置き、読み終わる前でも配置の変更と削除を受け付ける。 */
export class KittyImages {
  readonly #entries = new Map<number, Entry>();
  readonly #refresh: () => void;
  #bytes = 0;
  #reading = false;
  #partial: KittyCommand | null = null;

  constructor(refresh: () => void) {
    this.#refresh = refresh;
  }

  get(id: number): (Placement & { bitmap: ImageBitmap }) | null {
    const entry = this.#entries.get(id);
    if (!entry?.bitmap || !entry.cols || !entry.rows) return null;
    return { bitmap: entry.bitmap, cols: entry.cols, rows: entry.rows };
  }

  /** つなぎ直すと印だけが戻る。同じ端末なら、送り終えた画像を残しておく。 */
  reset(sameTerminal: boolean): void {
    this.#partial = null;
    if (!sameTerminal) {
      for (const id of this.#entries.keys()) this.#remove(id);
    }
  }

  #remove(id: number): void {
    const entry = this.#entries.get(id);
    if (!entry) return;
    this.#entries.delete(id);
    this.#bytes -= entry.bytes;
    entry.bitmap?.close();
  }

  handle(command: KittyCommand): void {
    const { control, payload } = command;
    const action = control.get("a") ?? "t";
    const id = kittyNumber(control.get("i"));
    if (action === "d") {
      this.#partial = null;
      // 小文字の i は置き方だけを消し、あとの a=p で、送り直さずに置き直せるようにする。
      // 画面の場所で選ぶ消し方（a・c・p など）は、場所を持たない文字の印の画像（U=1）には効かない。
      const which = control.get("d");
      const entry = this.#entries.get(id);
      if (which === "I") this.#remove(id);
      else if (which === "i" && entry) Object.assign(entry, { cols: 0, rows: 0 });
      else return;
      this.#refresh();
      return;
    }
    if (action === "p") {
      const entry = this.#entries.get(id);
      if (entry && control.get("U") === "1") {
        Object.assign(entry, placement(command));
        this.#refresh();
      }
      return;
    }
    if (action !== "t" && action !== "T") return;

    // 分けたときは、先頭だけに番号や形式があり、続きには m と q しかない。
    const first = this.#partial;
    this.#partial = null;
    if (first && !control.has("a") && !control.has("i")) {
      if (first.payload.length + payload.length > MAX_KITTY_BYTES) return;
      command = { control: first.control, payload: first.payload + payload };
    } else if (!id || (action === "T" && control.get("U") !== "1")) return;
    if (control.get("m") === "1") this.#partial = command;
    else this.#store(command);
  }

  #store(command: KittyCommand): void {
    let source: Source | null;
    try {
      source = sourceOf(command);
    } catch {
      // 壊れた base64 や、ブラウザで作れない大きさの画像は捨てる。
      return;
    }
    if (!source) return;
    const id = kittyNumber(command.control.get("i"));
    const size = command.control.get("U") === "1" ? placement(command) : { cols: 0, rows: 0 };
    this.#remove(id);
    this.#entries.set(id, { ...size, source: source.data, bytes: source.bytes, bitmap: null });
    this.#bytes += source.bytes;
    while (this.#entries.size > MAX_IMAGES || this.#bytes > MAX_BYTES) this.#remove(this.#entries.keys().next().value!);
    this.#refresh();
    if (!this.#reading) void this.#read();
  }

  /** 一度に開くのは 1 枚。待つ間に追加された分も Map の順に開く。 */
  async #read(): Promise<void> {
    this.#reading = true;
    for (const [id, entry] of this.#entries) {
      if (!entry.source) continue;
      const data = entry.source;
      entry.source = null;
      let bitmap: ImageBitmap;
      try {
        bitmap = await createImageBitmap(data);
      } catch {
        if (this.#entries.get(id) === entry) this.#remove(id);
        continue;
      }
      // 開く間に、消された、同じ番号に別の画像が来た、または端末が替わった。
      if (this.#entries.get(id) !== entry) bitmap.close();
      else {
        entry.bitmap = bitmap;
        this.#refresh();
      }
    }
    this.#reading = false;
  }
}
