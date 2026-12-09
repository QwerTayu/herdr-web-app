/** 画面の下に出すこのアプリの版。ビルドのときに、vite と vitest が package.json の version を埋め込む。 */
declare const __APP_VERSION__: string;

export const APP_VERSION: string = __APP_VERSION__;
