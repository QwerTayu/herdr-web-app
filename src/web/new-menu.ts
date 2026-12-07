import { type Agent, type AgentCheck, AGENTS } from "./agents.ts";

// 「+」のメニューに並ぶもの。中身と順は、アプリの mods/new-menu に合わせた。文字もアプリと同じ英語にする。

export type MenuRow =
  | { readonly kind: "terminal"; readonly enabled: boolean; readonly hint: string }
  | { readonly kind: "caption"; readonly label: string }
  /** `hint` は、押すキーの数か「not installed」。 */
  | { readonly kind: "agent"; readonly agent: Agent; readonly enabled: boolean; readonly hint: string }
  /** 足す先の space がなく、エージェントを選べない。 */
  | { readonly kind: "agents"; readonly enabled: false }
  | { readonly kind: "note"; readonly text: string; readonly busy: boolean }
  | { readonly kind: "separator" }
  /** `machine` は、作る先のマシン。足す先の space のマシンなら、名前を出さない。 */
  | { readonly kind: "space"; readonly machine: string; readonly label: string; readonly enabled: boolean; readonly hint: string }
  | { readonly kind: "worktree"; readonly action: "new" | "open"; readonly enabled: boolean };

export type MenuInput = {
  /** 足す先の space のマシン。一覧から開いたときは null。 */
  readonly machine: string | null;
  /** 足す先の space のマシンの、入っているエージェント。 */
  readonly check: AgentCheck;
  /** 一覧から開いたときに選べるマシン。`online` でなければ押せない。 */
  readonly machines: readonly { readonly name: string; readonly online: boolean }[];
  /** Cmd+T・Cmd+N を受ける窓か。受けるときだけ、印を出す。 */
  readonly appKeys: boolean;
  /** 数のキーで選べるか。指だけの画面では出さない。 */
  readonly digits: boolean;
};

/** 入っていないものは、アプリと同じく 2 つまで、薄く出す。 */
const NOT_INSTALLED_SHOWN = 2;

/** 数のキー（1 から）で始めるもの。入っているものだけ。 */
export function installedAgents(check: AgentCheck): readonly Agent[] {
  const installed = new Set(check.installed ?? []);
  return AGENTS.filter(({ key }) => installed.has(key));
}

export function menuRows({ machine, check, machines, appKeys, digits }: MenuInput): readonly MenuRow[] {
  const worktrees: MenuRow[] = [
    { kind: "worktree", action: "new", enabled: machine !== null },
    { kind: "worktree", action: "open", enabled: machine !== null },
  ];
  if (machine === null) {
    const spaces: MenuRow[] =
      machines.length === 1
        ? machines.map(({ name, online }) => ({ kind: "space", machine: name, label: "New space", enabled: online, hint: appKeys ? "⌘N" : "" }))
        : [
            { kind: "caption", label: "New space on" },
            ...machines.map(({ name, online }): MenuRow => ({ kind: "space", machine: name, label: name, enabled: online, hint: "" })),
          ];
    return [
      { kind: "terminal", enabled: false, hint: "" },
      { kind: "agents", enabled: false },
      { kind: "separator" },
      ...spaces,
      { kind: "separator" },
      ...worktrees,
    ];
  }
  const installed = installedAgents(check);
  const missing = check.failed ? [] : AGENTS.filter((agent) => check.installed !== null && !installed.includes(agent));
  const agents: MenuRow[] = [
    ...installed.map((agent, i): MenuRow => ({ kind: "agent", agent, enabled: true, hint: digits && i < 9 ? String(i + 1) : "" })),
    ...missing.slice(0, NOT_INSTALLED_SHOWN).map((agent): MenuRow => ({ kind: "agent", agent, enabled: false, hint: "not installed" })),
  ];
  const notes: MenuRow[] = check.failed
    ? [{ kind: "note", text: "Could not check installed agents", busy: false }]
    : check.installed === null
      ? [{ kind: "note", text: "Checking installed agents…", busy: true }]
      : [];
  return [
    { kind: "terminal", enabled: true, hint: appKeys ? "⌘T" : "" },
    { kind: "caption", label: "Start an agent" },
    ...agents,
    ...notes,
    { kind: "separator" },
    { kind: "space", machine, label: "New space", enabled: true, hint: appKeys ? "⌘N" : "" },
    ...worktrees,
  ];
}

/**
 * Cmd+T と Cmd+N をページが受けられる窓か。Mac の、アプリとして入れた Chrome の窓だけ。普通のタブでは、
 * ブラウザが新しいタブと窓に使う。iPad のホーム画面のアプリも Mac と名乗るので、指で触れる画面を外す。
 */
export function takesAppKeys({ platform, maxTouchPoints, standalone, brands }: AppWindow): boolean {
  const isMac = /^Mac/.test(platform) && maxTouchPoints <= 1;
  const isChrome = brands.some((brand) => /Chrom/.test(brand));
  return isMac && standalone && isChrome;
}

export type AppWindow = {
  readonly platform: string;
  readonly maxTouchPoints: number;
  /** アプリとして開いた窓（`display-mode: standalone`）。 */
  readonly standalone: boolean;
  /** `navigator.userAgentData.brands` の名前。ない（Safari・Firefox）なら空。 */
  readonly brands: readonly string[];
};

/** このページの窓。 */
export function thisWindow(): AppWindow {
  const data = (navigator as Navigator & { userAgentData?: { brands?: readonly { brand: string }[] } }).userAgentData;
  return {
    platform: navigator.platform,
    maxTouchPoints: navigator.maxTouchPoints,
    standalone: matchMedia("(display-mode: standalone)").matches,
    brands: data?.brands?.map(({ brand }) => brand) ?? [],
  };
}
