// 画面の指し方（指かマウスか）を見る決まり。NewMenu・OpenChoice・open-choice が同じ決まりを使うので、ここに 1 つだけ置く。

/** 指で押す画面（iPhone・iPad）。ソフトキーボードに Esc がないので、押してClose・作るボタンを出す。 */
export const touch = (): boolean => matchMedia("(any-pointer: coarse)").matches;

/**
 * 指だけの画面。指でもマウスでも押せる画面（タッチのノート PC）は、ここには入らない。
 * ポインタを 1 つも持たない画面（キーボードだけ）も、指だけの画面ではない。
 */
export const fingersOnly = (): boolean => touch() && !matchMedia("(any-pointer: fine)").matches;
