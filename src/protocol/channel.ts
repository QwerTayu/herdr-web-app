import type { CloseReason } from "./frame.ts";

/** channel が終わったわけ。 */
export type ChannelEnd =
  /** core が理由を付けて閉じた。プログラムが終わった。 */
  | ({ readonly kind: "ended" } & CloseReason)
  /** 理由のない CLOSE。自分の `close` への返事か、core が中継をやめた。 */
  | { readonly kind: "detached" }
  /** 接続ごと切れた。端末は動き続けている。 */
  | { readonly kind: "disconnected"; readonly error: Error };

/** 0 でない channel に届くものの受け手。 */
export interface Channel {
  receive(data: Uint8Array): void;
  /** 一度だけ呼ばれ、そのあとは何も呼ばれない。 */
  end(end: ChannelEnd): void;
}
