/** 断るわけと HTTP の番号。画面は本文の `reason` を見て、次に何をすればよいかを伝える。 */
const STATUS = {
  /** Access のログインがないか、切れている。 */
  signIn: 401,
  /** ほかのページから来たか、https でない。 */
  foreignPage: 403,
  /** このブラウザの登録がないか、切れている。 */
  register: 403,
  /** 番号が違うか、もう使われている。 */
  wrongCode: 403,
  badRequest: 400,
  /** 通してよいかを確かめられない。 */
  unavailable: 503,
  /** この Hub には、フィードバックを送る設定がない。 */
  feedbackOff: 503,
  /** この Hub には、プッシュ通知の設定がない。 */
  pushOff: 503,
  /** 知らないプッシュサービスなので、送らない。 */
  pushServiceUnknown: 400,
  /** フィードバックを 1 時間に送れる数を越えた。 */
  tooMany: 429,
  /** メールを送れなかった。 */
  sendFailed: 502,
} as const;

export function refuse(reason: keyof typeof STATUS): Response {
  return Response.json({ reason }, { status: STATUS[reason] });
}

/** Hub の設定が間違っている。`problem` には、直すところだけを書き、値を入れない。 */
export function refuseMisconfigured(problem: string): Response {
  return Response.json({ reason: "misconfigured", problem }, { status: 500 });
}

/** 番号の間違いが続いたので、正しい番号も断っている。 */
export function refuseWhileLocked(retryAfterSeconds: number): Response {
  const headers = { "Retry-After": String(retryAfterSeconds) };
  return Response.json({ reason: "locked", retryAfterSeconds }, { status: 429, headers });
}
