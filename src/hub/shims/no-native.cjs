// ssh2 が「あれば使う」ネイティブの部品の代わり。読み込みに失敗させて、JavaScript だけの実装を使わせる。
throw new Error("native binding is not available on Workers");
