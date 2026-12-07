// ファイルを分けて運ぶときの、かたまり 1 つの大きさ。送るときも読むときも、同じ決め方にする。
// 大きさの決め方は、herdr-core が core どうしで送るときと同じ。

const PIECE_MIN_BYTES = 4 * 1024;
const PIECE_MAX_BYTES = 1024 * 1024;
/** かたまり 1 つを、だいたいこの時間で運び終える。打鍵や端末の文字が後ろで待つのも、これくらいになる。 */
const PIECE_MS = 350;

/** 小さく始め、速い回線では 2 倍ずつ大きくする。かかった時間を `took` で伝える。 */
export class PieceSize {
  readonly #unit: number;
  #bytes = PIECE_MIN_BYTES;
  /** いちばん早く来た答え。往復にかかる時間とみなす。 */
  #roundTrip = Number.POSITIVE_INFINITY;

  /** 大きさは、いつも `unit` の倍数にする。`unit` は 4 KiB を割り切る数。 */
  constructor(unit = 1) {
    this.#unit = unit;
  }

  get bytes(): number {
    return this.#bytes;
  }

  took(ms: number): void {
    this.#roundTrip = Math.min(this.#roundTrip, ms);
    const fits = (this.#bytes * PIECE_MS) / Math.max(1, ms - this.#roundTrip);
    const wanted = Math.min(fits, this.#bytes * 2, PIECE_MAX_BYTES);
    this.#bytes = Math.max(PIECE_MIN_BYTES, Math.floor(wanted / this.#unit) * this.#unit);
  }
}
