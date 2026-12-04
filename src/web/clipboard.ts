import { listsFiles } from "./file-name.ts";
import { filesIn, type Picked } from "./prepare.ts";

/** 貼り付けたもののうち、送るファイル。文字を貼り付けるときは空。イベントを受けたその場で呼ぶ。 */
export function pastedFiles(data: DataTransfer): Picked[] {
  const files = filesIn(data);
  const text = data.getData("text/plain");
  // 表計算や文書のアプリは、文字と、それを写した絵を一緒に入れる。文字は HTML でも入れるので、ファイルの名前と同じ文字でも見分けられる。
  const names = files.map(({ file }) => file.name);
  const isNames = !data.types.includes("text/html") && listsFiles(text, names);
  return text.trim() === "" || isNames ? files : [];
}

/** クリップボードにあるもの。両方あれば文字。`neither` は、どちらもないか、このブラウザでは読めないとき。 */
export type Clip =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "image"; readonly file: File }
  | { readonly kind: "neither" };

/**
 * 人が押したその場で呼ぶ。読ませてもらえなければ、失敗する。
 * iPhone の Safari は、読むたびに小さな「ペースト」の確認を出すので、文字も画像も 1 度の `read` で読む。
 */
export async function readClipboard(): Promise<Clip> {
  const { clipboard } = navigator;
  if (!clipboard.read) return textOr(await clipboard.readText(), null);
  const items = await clipboard.read();
  const find = async (matches: (type: string) => boolean) => {
    for (const item of items) {
      const type = item.types.find(matches);
      if (type) return item.getType(type);
    }
    return null;
  };
  const text = await (await find((type) => type === "text/plain"))?.text();
  return textOr(text ?? "", await find((type) => type.startsWith("image/")));
}

function textOr(text: string, image: Blob | null): Clip {
  if (image && text.trim() === "") {
    const extension = image.type.replace(/^image\/|\+.*$/g, "");
    return { kind: "image", file: new File([image], `クリップボードの画像.${extension}`, { type: image.type }) };
  }
  return text === "" ? { kind: "neither" } : { kind: "text", text };
}
