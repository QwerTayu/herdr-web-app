/** xterm 6 には APC の受け口がない。kitty の画像の合図だけ、書く前に取り出す。 */
export type KittyCommand = {
  readonly control: ReadonlyMap<string, string>;
  readonly payload: string;
};

/** 前の文字に対する応答と次の文字に対する応答の間に、合図への返事を挟む。 */
type Positioned = KittyCommand & { readonly offset: number };

const ESC = 0x1b;
export const MAX_KITTY_BYTES = 16 * 1024 * 1024;
const decoder = new TextDecoder();

function parse(body: string, offset: number): Positioned | null {
  const at = body.indexOf(";");
  const header = at < 0 ? body : body.slice(0, at);
  // 1 文字のキーと数値などの短い値だけ。大きな文字列を際限なく分けない。
  if (header.length > 1024) return null;
  const control = new Map<string, string>();
  if (header) {
    for (const field of header.split(",")) {
      if (!/^[a-zA-Z]=[-a-zA-Z0-9]+$/.test(field)) return null;
      control.set(field.charAt(0), field.slice(2));
    }
  }
  return { control, payload: at < 0 ? "" : body.slice(at + 1), offset };
}

/** CAN か SUB の場所。なければ -1。 */
function cancelAt(bytes: Uint8Array): number {
  const can = bytes.indexOf(0x18);
  const sub = bytes.indexOf(0x1a);
  return can < 0 || sub < 0 ? Math.max(can, sub) : Math.min(can, sub);
}

/**
 * 合図は ESC \ で終わる。ほかの ESC か、CAN か、SUB が先に来たら、合図を捨て、そこから文字として読み直す。
 * xterm の APC の読み方と同じ。送る途中でプログラムが止まると、合図は閉じない。
 * つなぎ直したら、前のつながりで読みかけの合図は引き継がない。
 */
export class KittyReader {
  /** かたまりの末尾の ESC か ESC _ 。 */
  #tail = new Uint8Array();
  /** null は APC の外。上限を超えたら中身を捨て、終わりだけを探す。 */
  #body: string | null = null;
  #size = 0;

  read(data: Uint8Array): { text: Uint8Array; commands: Positioned[] } {
    if (this.#tail.length) {
      const joined = new Uint8Array(this.#tail.length + data.length);
      joined.set(this.#tail);
      joined.set(data, this.#tail.length);
      data = joined;
      this.#tail = new Uint8Array();
    }
    const commands: Positioned[] = [];
    // 色やカーソルの制御だけなら、元のバイト列のまま渡す。
    let text: Uint8Array | undefined;
    let length = 0;
    let start = 0;
    for (let i = data.indexOf(ESC); ; i = data.indexOf(ESC, i + 1)) {
      if (this.#body !== null) {
        const cut = cancelAt(data.subarray(start, i < 0 ? data.length : i));
        if (cut >= 0) {
          this.#leave();
          start += cut;
        }
      }
      if (i < 0) break;
      if (i + 1 === data.length) {
        this.#tail = new Uint8Array(data.subarray(i));
        break;
      }
      const next = data[i + 1];
      if (this.#body !== null) {
        if (next === 0x5c) { // ESC \
          this.#append(data.subarray(start, i));
          const command = this.#size > MAX_KITTY_BYTES ? null : parse(this.#body, length);
          if (command) commands.push(command);
          this.#leave();
          i++;
          start = i + 1;
          continue;
        }
        this.#leave();
        start = i;
      }
      if (next !== 0x5f) continue;
      if (i + 2 === data.length) {
        this.#tail = new Uint8Array(data.subarray(i));
        break;
      }
      if (data[i + 2] === 0x47) { // ESC _ G
        text ??= new Uint8Array(data.length);
        text.set(data.subarray(start, i), length);
        length += i - start;
        this.#body = "";
        i += 2;
        start = i + 1;
      }
    }
    const rest = start || this.#tail.length ? data.subarray(start, data.length - this.#tail.length) : data;
    if (this.#body === null) {
      if (!text) return { text: rest, commands };
      text.set(rest, length);
      length += rest.length;
    } else {
      this.#append(rest);
    }
    return { text: text?.subarray(0, length) ?? new Uint8Array(), commands };
  }

  #leave(): void {
    this.#body = null;
    this.#size = 0;
  }

  #append(bytes: Uint8Array): void {
    this.#size += bytes.length;
    if (this.#size > MAX_KITTY_BYTES) {
      this.#body = "";
    } else {
      // 合図の中身は ASCII（制御の並びと base64）。
      this.#body += decoder.decode(bytes);
    }
  }
}

/** 画像の番号・寸法。返事に端末の出力をそのまま写さない。 */
export function kittyNumber(value: string | undefined): number {
  if (!value || !/^\d{1,10}$/.test(value)) return 0;
  const n = Number(value);
  return n <= 0xffffffff ? n : 0;
}

export function kittyReply({ control }: KittyCommand): Uint8Array | null {
  const id = kittyNumber(control.get("i"));
  const quiet = control.get("q");
  if (control.get("a") !== "q" || !id || quiet === "2") return null;
  const direct = (control.get("t") ?? "d") === "d";
  if (direct && quiet === "1") return null;
  const answer = direct ? "OK" : "ENOTSUPPORTED:only direct transmission";
  return new TextEncoder().encode(`\x1b_Gi=${id};${answer}\x1b\\`);
}
