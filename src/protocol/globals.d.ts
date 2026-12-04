// ES の標準にはなく、ブラウザ・Worker・Node のどれにもあるもの。src/protocol で使ってよいのはこの 2 つだけ。
declare class TextEncoder {
  encode(text: string): Uint8Array<ArrayBuffer>;
}
declare class TextDecoder {
  decode(bytes: Uint8Array): string;
}
