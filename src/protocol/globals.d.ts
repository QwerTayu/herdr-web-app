// ES の標準にはなく、ブラウザ・Worker・Node のどれにもあるもの。src/protocol で使ってよいのはこの 2 つだけ。
declare class TextEncoder {
  // Worker の型に合わせる。ブラウザと Node の型は Uint8Array<ArrayBuffer> で、これより狭い。
  encode(text: string): Uint8Array;
}
declare class TextDecoder {
  /** `fatal` なら、UTF-8 として読めないところで TypeError を出す。Worker の型は、どちらも省けない。 */
  constructor(label?: "utf-8", options?: { fatal: boolean; ignoreBOM: boolean });
  decode(bytes: Uint8Array): string;
}
