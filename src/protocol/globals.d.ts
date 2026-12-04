// ES の標準にはなく、ブラウザ・Worker・Node のどれにもあるもの。src/protocol で使ってよいのはこの 2 つだけ。
declare class TextEncoder {
  // Worker の型に合わせる。ブラウザと Node の型は Uint8Array<ArrayBuffer> で、これより狭い。
  encode(text: string): Uint8Array;
}
declare class TextDecoder {
  decode(bytes: Uint8Array): string;
}
