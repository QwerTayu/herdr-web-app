import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { Alerts, DONE_MS, type Watched } from "./alerts.ts";
import type { AgentStatus } from "./layout.ts";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const NONE: ReadonlySet<string> = new Set();

const watched = (key: string, status: AgentStatus | null, options: { space?: string | null; message?: string } = {}): Watched => ({
  key,
  status,
  space: options.space === undefined ? `space ${key}` : options.space,
  message: options.message ?? "",
});

/** 今出ている知らせの、端末と状態。 */
const shown = (alerts: Alerts) => alerts.state.get().map(({ key, status }) => `${key}:${status}`);

/** 初めに `working` で見せてから、`next` に変える。 */
function changed(alerts: Alerts, next: readonly Watched[], viewing = NONE) {
  alerts.follow(
    next.map((each) => ({ ...each, status: "working" })),
    viewing,
  );
  alerts.follow(next, viewing);
}

test("見ていない端末が「入力待ち」か「完了」に変わったら、古い順に知らせる。言葉と space も渡す", () => {
  const alerts = new Alerts();
  alerts.follow([watched("a", "working"), watched("b", "working"), watched("c", "working")], NONE);
  alerts.follow([watched("a", "blocked", { message: "Allow Bash?" }), watched("b", "working"), watched("c", "working")], NONE);
  alerts.follow([watched("a", "blocked"), watched("b", "done"), watched("c", "idle")], NONE);
  expect(shown(alerts)).toEqual(["a:blocked", "b:done"]);
  expect(alerts.state.get()[0]).toMatchObject({ space: "space a", message: "Allow Bash?" });
});

test("初めて見た端末は、もう待っていても知らせない", () => {
  const alerts = new Alerts();
  alerts.follow([watched("a", "blocked"), watched("b", "done")], NONE);
  expect(shown(alerts)).toEqual([]);
});

test("見ている端末と、どのタブにもない端末と、作業中への変化は知らせない", () => {
  const alerts = new Alerts();
  changed(alerts, [watched("a", "blocked"), watched("b", "done", { space: null })], new Set(["a"]));
  alerts.follow([watched("a", "blocked"), watched("b", "done", { space: null }), watched("c", "idle")], new Set(["a"]));
  alerts.follow([watched("a", "blocked"), watched("b", "done", { space: null }), watched("c", "working")], new Set(["a"]));
  expect(shown(alerts)).toEqual([]);
});

test("知らせた端末を見たら、消す", () => {
  const alerts = new Alerts();
  changed(alerts, [watched("a", "blocked"), watched("b", "blocked")]);
  alerts.follow([watched("a", "blocked"), watched("b", "blocked")], new Set(["a"]));
  expect(shown(alerts)).toEqual(["b:blocked"]);
});

test("状態がもう知らせたものでなければ消す。待っていたものが作業に戻ったか、終えたものをほかで見た", () => {
  const alerts = new Alerts();
  changed(alerts, [watched("a", "blocked"), watched("b", "done")]);
  alerts.follow([watched("a", "working"), watched("b", "idle")], NONE);
  expect(shown(alerts)).toEqual([]);
});

test("同じ端末がまた変わったら、古い知らせを外して、新しいものを最後に足す", () => {
  const alerts = new Alerts();
  changed(alerts, [watched("a", "blocked"), watched("b", "blocked")]);
  alerts.follow([watched("a", "done"), watched("b", "blocked")], NONE);
  expect(shown(alerts)).toEqual(["b:blocked", "a:done"]);
});

test("一覧から消えた端末も覚えておき、戻ったときに変わっていれば知らせる（マシンをつなぎ直したとき）", () => {
  const alerts = new Alerts();
  alerts.follow([watched("a", "working")], NONE);
  alerts.follow([], NONE);
  alerts.follow([watched("a", "blocked")], NONE);
  expect(shown(alerts)).toEqual(["a:blocked"]);
});

test("「完了」は 8 秒で消え、「入力待ち」は残る", () => {
  const alerts = new Alerts();
  changed(alerts, [watched("a", "blocked"), watched("b", "done")]);
  vi.advanceTimersByTime(DONE_MS - 1);
  expect(shown(alerts)).toEqual(["a:blocked", "b:done"]);
  vi.advanceTimersByTime(1);
  expect(shown(alerts)).toEqual(["a:blocked"]);
  vi.advanceTimersByTime(60_000);
  expect(shown(alerts)).toEqual(["a:blocked"]);
});

test("帯の上にいる間とページが隠れている間は、「完了」を消さない。両方終わってから 8 秒数え直す", () => {
  const alerts = new Alerts();
  alerts.hold("page", true);
  changed(alerts, [watched("a", "done")]);
  vi.advanceTimersByTime(60_000);
  alerts.hold("pointer", true);
  alerts.hold("page", false);
  vi.advanceTimersByTime(60_000);
  expect(shown(alerts)).toEqual(["a:done"]);
  vi.advanceTimersByTime(DONE_MS - 1000);
  alerts.hold("pointer", false);
  vi.advanceTimersByTime(DONE_MS - 1);
  expect(shown(alerts)).toEqual(["a:done"]);
  vi.advanceTimersByTime(1);
  expect(shown(alerts)).toEqual([]);
});

test("× で消す。全部消えたら、帯の上にいたことも忘れる（消えた帯からは、離れた知らせが届かない）", () => {
  const alerts = new Alerts();
  changed(alerts, [watched("a", "blocked"), watched("b", "done")]);
  alerts.hold("pointer", true);
  const [first, second] = alerts.state.get();
  alerts.dismiss(first?.id ?? 0);
  expect(shown(alerts)).toEqual(["b:done"]);
  alerts.dismiss(second?.id ?? 0);
  changed(alerts, [watched("c", "done")]);
  vi.advanceTimersByTime(DONE_MS);
  expect(shown(alerts)).toEqual([]);
});

test("何も変わらなければ、知らせの一覧を作り直さない（描き直さない）", () => {
  const alerts = new Alerts();
  changed(alerts, [watched("a", "blocked")]);
  const before = alerts.state.get();
  alerts.follow([watched("a", "blocked")], NONE);
  expect(alerts.state.get()).toBe(before);
});
