// SSH の決まりを破るサーバー。ssh2 1.16.0 のサーバーの、公開されていない部分を使う。
import ssh2, { type Connection, type ParsedKey, type ServerConfig } from "ssh2";
import { type KeyPair, Line } from "./local-ssh.ts";

/** ホスト鍵と署名を運ぶメッセージの番号。暗号を使う前は、長さ 4 バイトと詰め物の長さ 1 バイトのあとに来る。 */
const KEXDH_REPLY = 31;

interface Protocol {
  readonly _cipher: { encrypt(packet: Buffer): void };
  readonly _kex: { finish(): void };
  readonly _hostKeys: Record<string, ParsedKey>;
  readonly _authsQueue: string[];
  serviceAccept(name: string): void;
  authPKOK(algorithm: string, key: Buffer): void;
  authSuccess(): void;
}

const protocolOf = (client: Connection) => (client as unknown as { readonly _protocol: Protocol })._protocol;

export function readKey(text: string): ParsedKey {
  const key = ssh2.utils.parseKey(text);
  if (key instanceof Error) throw key;
  return key;
}

const hostKeys = (key: ParsedKey) => [{ key }] as unknown as ServerConfig["hostKeys"];

/** ホスト鍵を見せるのと同時に、相手の返事を待たずに、ログインが通るところまでを 1 つのかたまりで送る。 */
export function rushing(hostKey: KeyPair, login: KeyPair): Promise<Line> {
  return Line.serve((socket) => {
    const key = readKey(hostKey.privateKey);
    const sign = key.sign.bind(key);
    const server = new ssh2.Server({ hostKeys: hostKeys(key) }, (client) => {
      client.on("error", () => {});
      // ssh2 は、署名のすぐあとに KEXDH_REPLY と NEWKEYS を送る。
      key.sign = (data, algorithm) => {
        socket.cork();
        process.nextTick(() => {
          const protocol = protocolOf(client);
          protocol._kex.finish();
          protocol._authsQueue.push("publickey", "publickey");
          protocol.serviceAccept("ssh-userauth");
          protocol.authPKOK("ssh-ed25519", readKey(login.publicKey).getPublicSSH());
          protocol.authSuccess();
          socket.uncork();
        });
        return sign(data, algorithm);
      };
    });
    server.injectSocket(socket);
  });
}

/** 正しいホスト鍵を持っているが、ホスト鍵と署名を運ぶメッセージを `tamper` で書き換えて送る。 */
export function tampering(hostKey: KeyPair, tamper: (reply: Buffer) => void): Promise<Line> {
  return Line.serve((socket) => {
    const server = new ssh2.Server({ hostKeys: [hostKey.privateKey] }, (client) => {
      client.on("error", () => {});
      const { _cipher: cipher } = protocolOf(client);
      const encrypt = cipher.encrypt.bind(cipher);
      cipher.encrypt = (packet) => {
        if (packet[5] === KEXDH_REPLY) tamper(packet);
        encrypt(packet);
      };
    });
    server.injectSocket(socket);
  });
}

/** ログインを通し、コマンドが動いたら、`next` のホスト鍵で鍵を取り替える。断られても、相手が閉じるまで閉じない。 */
export function swapping(hostKey: KeyPair, next: KeyPair): Promise<Line> {
  return Line.serve((socket) => {
    const server = new ssh2.Server({ hostKeys: [hostKey.privateKey] }, (client) => {
      client.on("error", () => {});
      client.on("authentication", (login) => login.accept());
      client.on("session", (accept) =>
        accept().on("exec", (accept) => {
          accept();
          protocolOf(client)._hostKeys["ssh-ed25519"] = readKey(next.privateKey);
          socket.end = () => socket;
          socket.on("end", () => socket.destroy());
          client.rekey();
        }),
      );
    });
    server.injectSocket(socket);
  });
}
