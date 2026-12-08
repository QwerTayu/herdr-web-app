import { Duplex } from "node:stream";
import type { ClientChannel } from "ssh2";
import { ConfigError, type Machine } from "./config.ts";
import type { Dial } from "./pipe.ts";

/** TCP をつなぎ始めてから `hc connect` が動くまでの上限。 */
const CONNECT_TIMEOUT_MS = 15_000;

/** 合図を送る間隔。次の合図までに返事がなければ、切れたとみなす。 */
const KEEPALIVE_MS = 30_000;

/** 切るときに、送りかけのものを送り終えるのを待つ上限。 */
const FLUSH_TIMEOUT_MS = 1_000;

/** ssh2 1.16.0 のエラーのうち、相手が設定のホスト鍵の持ち主だと示せなかったものの、文の始まり。 */
const HOST_NOT_PROVEN = [
  "Host denied (verification failed)",
  "Handshake failed: no matching host key format",
  "Handshake failed: signature verification failed",
  "Host key does not match negotiated type",
  "Received malformed host public key",
  "Malformed packet while reading signature",
  "Wrong signature type: ",
];

export interface Login {
  readonly machine: Machine;
  readonly sshKey: string;
  /** Workers VPC のバインディング。 */
  readonly mesh: Pick<Fetcher, "connect">;
}

/** SSH の鍵を確かめ、マシンにつなぐ関数を返す。この時点ではまだつながない。 */
export async function prepareHcConnect({ machine, sshKey, mesh }: Login): Promise<Dial> {
  // ssh2 は読み込むときに乱数を使う。Workers はグローバルスコープでの乱数を断るので、リクエストの中で読み込む。
  const { Client, utils } = await import("ssh2");
  let usable = false;
  try {
    const key = utils.parseKey(sshKey);
    usable = !(key instanceof Error) && key.isPrivateKey();
  } catch {
    // 壊れた鍵では、ssh2 は Error を返すほかに、例外を出すことも、undefined を返すこともある。
  }
  if (!usable) throw new ConfigError("The SSH_KEY secret can't be read as a private key");

  return ({ opened, data, ended }) => {
    const socket = toDuplex(mesh.connect(machine.address));
    const client = new Client();
    /** 動いている `hc connect`。 */
    let running: ClientChannel | null = null;
    /** ホスト鍵を確かめ終えてから、ログインが通るまでの間だけ true。 */
    let loggingIn = false;
    const lost = (detail: string) => ended(socket.readableDidRead ? "failed" : "unreachable", detail);

    const deadline = setTimeout(() => lost("timed out"), CONNECT_TIMEOUT_MS);
    socket.on("end", () => socket.destroy());
    socket.on("close", () => lost("the socket closed"));

    // 鍵を取り替えるたびに起きるので、最初の 1 度だけを見る。
    client.once("handshake", () => {
      loggingIn = true;
    });
    client.on("error", (error) => {
      // code が数なのは、相手が送ってきた DISCONNECT だけ。sshd は、試した回数が上限に届くと、断る返事の代わりに送る。
      const disconnected = "code" in error && typeof error.code === "number";
      if (error.level === "client-authentication" || (loggingIn && disconnected)) ended("loginRefused", error.message);
      else if (HOST_NOT_PROVEN.some((start) => error.message.startsWith(start))) {
        // 相手が誰かわからないので、送りかけのものを待たない。
        socket.destroy();
        ended("hostKeyMismatch", error.message);
      } else lost(error.message);
    });
    client.on("ready", () => {
      if (!loggingIn) return;
      loggingIn = false;
      // マシンの authorized_keys でも、この鍵で動くコマンドを `hc connect` に固定しておく。
      client.exec("hc connect", (error, stream) => {
        if (error) return lost(error.message);
        clearTimeout(deadline);
        running = stream;
        let exit: number | string | null = null;
        stream.on("data", data);
        // 読まないと、溜まったところで止まり、終わりも届かない。
        stream.stderr.resume();
        stream.on("exit", (code: number | null, signal?: string) => {
          exit = code ?? signal ?? null;
        });
        stream.on("close", () => {
          running = null;
          ended(exit === 0 ? "ended" : "failed", `hc connect exit code: ${exit}`);
        });
        opened((bytes, sent) => void stream.write(bytes, () => sent()));
      });
    });

    client.connect({
      sock: socket,
      username: machine.user,
      privateKey: sshKey,
      authHandler: ["publickey"],
      hostVerifier: (key: Buffer, verify: (valid: boolean) => void) => {
        const valid = key.equals(machine.hostKey);
        verify(valid);
        // ssh2 は、断ったあとも、同じかたまりで届いた続きを読み、ログインの署名まで進む。例外で抜けて、そこで止める。
        if (!valid) throw new Error("Rejected the host key");
      },
      algorithms: {
        // ssh2 は、相手が決めて送ってくる素数を確かめない。
        kex: { remove: "diffie-hellman-group-exchange-sha256", append: [], prepend: [] },
        serverHostKey: ["ssh-ed25519"],
        // chacha20-poly1305 は、Workers が断る「その場で作る WebAssembly」を使う。
        cipher: ["aes128-gcm@openssh.com", "aes256-gcm@openssh.com"],
        // GCM では使わない。書かなければ、ssh2 は SHA-1 のものも差し出す。
        hmac: ["hmac-sha2-256-etm@openssh.com", "hmac-sha2-512-etm@openssh.com"],
        // ssh2 は、縮めて届いたデータを広げる大きさに上限を置かない。
        compress: ["none"],
      },
      readyTimeout: 0,
      keepaliveInterval: KEEPALIVE_MS,
      keepaliveCountMax: 1,
    });

    return () => {
      clearTimeout(deadline);
      if (socket.destroyed) return;
      const giveUp = setTimeout(() => socket.destroy(), FLUSH_TIMEOUT_MS);
      socket.on("close", () => clearTimeout(giveUp));
      socket.on("finish", () => socket.destroy());
      if (!running) return void client.end();
      // すぐに SSH を切ると、sshd が `hc connect` に渡す前のデータを捨てることがある。入力の終わりを伝え、終わるのを待つ。
      running.on("close", () => client.end());
      running.end();
    };
  };
}

/** Workers の TCP ソケットを、ssh2 が受け取れる形にする。 */
function toDuplex(socket: Socket): Duplex {
  const reader: ReadableStreamDefaultReader<Uint8Array> = socket.readable.getReader();
  const writer: WritableStreamDefaultWriter<Uint8Array> = socket.writable.getWriter();
  return new Duplex({
    read() {
      reader.read().then(
        ({ done, value }) => this.push(done ? null : value),
        (error) => this.destroy(error),
      );
    },
    write(chunk, _encoding, written) {
      writer.write(chunk).then(() => written(), written);
    },
    final(finished) {
      writer.close().then(() => finished(), finished);
    },
    destroy(error, destroyed) {
      // つなぎかけのソケットを閉じると、つながらなかったことでも失敗する。
      socket.close().catch(() => {});
      destroyed(error);
    },
  });
}
