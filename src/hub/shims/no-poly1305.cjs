// ssh2 の poly1305 の代わり。本物は、Workers が断る「その場で作る WebAssembly」を使う。
// ssh2 は読み込むときにこれを初期化するので、初期化だけ通す。暗号を AES に限るので、中身は呼ばれない。
module.exports = async () => ({
  _malloc: () => 0,
  cwrap: () => () => {
    throw new Error("poly1305 is not available on Workers");
  },
  HEAPU8: new Uint8Array(16),
});
