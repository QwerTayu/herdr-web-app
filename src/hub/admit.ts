import type { Admit } from "./hub.ts";

/** 本番の門番。Access の JWT・Origin・登録済みの Cookie を確かめるようになるまで、誰も通さない。 */
export const admit: Admit = async () => false;
