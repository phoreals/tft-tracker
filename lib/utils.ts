// ── Set Schedule ─────────────────────────────────────────────────

export interface TftSet {
  number: number;
  label: string;
  start: number;
  end: number;
}

// Registry of all tracked TFT sets, oldest first. The active set is derived from
// today's date (getActiveSet), so adding a future set here makes it activate
// automatically at its start date — no code change needed at rollover. Once the
// active set moves on, the previous set is never written to again and freezes
// into a browsable archive (see lib/kv.ts key namespacing).
//
// Set 19 ("Prismatic Tour") launched Wednesday 2026-12-02, so Set 18 ends the day
// before. Set 19's end is provisional—a ~4-month set is the norm, so it's penciled
// in at 2027-04-01. Update it when Riot announces the Set 20 launch.
export const SETS: TftSet[] = [
  { number: 17, label: "Set 17", start: new Date("2026-04-15T00:00:00").getTime(), end: new Date("2026-08-25T23:59:59").getTime() },
  { number: 18, label: "Set 18", start: new Date("2026-08-26T00:00:00").getTime(), end: new Date("2026-12-01T23:59:59").getTime() },
  { number: 19, label: "Set 19", start: new Date("2026-12-02T00:00:00").getTime(), end: new Date("2027-04-01T23:59:59").getTime() },
];

// Dev-only "now" override for previewing set rollover locally. Set
// NEXT_PUBLIC_PREVIEW_DATE (e.g. "2026-08-01") to make the app behave as if it
// were that date — e.g. to see the set switcher and archived views before Set 18
// actually starts. Ignored entirely in production; falls back to the real clock.
function nowMs(): number {
  if (process.env.NODE_ENV !== "production") {
    const preview = process.env.NEXT_PUBLIC_PREVIEW_DATE;
    if (preview) {
      const t = new Date(preview).getTime();
      if (!isNaN(t)) return t;
    }
  }
  return Date.now();
}

// Preview-aware current time. Exposed so dev mock data can honor
// NEXT_PUBLIC_PREVIEW_DATE too. In production this is just Date.now().
export function getNow(): number {
  return nowMs();
}

// The set currently being played — the latest set whose start date has passed.
// Server routes MUST call this per-request; do not rely on the SET_* aliases
// below, which are frozen at module-load time.
export function getActiveSet(now: number = nowMs()): TftSet {
  let active = SETS[0];
  for (const s of SETS) {
    if (s.start <= now && s.start >= active.start) active = s;
  }
  return active;
}

export function getSetByNumber(n: number): TftSet | undefined {
  return SETS.find((s) => s.number === n);
}

// Resolve a `?set=` URL param to a set, falling back to the active set for
// missing / unknown / not-yet-started values.
export function resolveSet(param?: string | null, now: number = nowMs()): TftSet {
  const n = param != null ? parseInt(param, 10) : NaN;
  if (!isNaN(n)) {
    const s = getSetByNumber(n);
    if (s && s.start <= now) return s;
  }
  return getActiveSet(now);
}

// Sets available to browse right now (started on or before `now`), newest first.
// A not-yet-started set is hidden until its start date.
export function getBrowsableSets(now: number = nowMs()): TftSet[] {
  return SETS.filter((s) => s.start <= now).sort((a, b) => b.start - a.start);
}

// Back-compat aliases: the active set at module-load time. Client bundles
// re-evaluate on load, so these are safe defaults for UI. Server routes must call
// getActiveSet() per-request (a warm serverless instance could otherwise hold a
// stale active set across the set boundary).
export const SET_START = getActiveSet().start;
export const SET_END = getActiveSet().end;
export const SET_NUMBER = getActiveSet().number;
export const SET_LABEL = getActiveSet().label;

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

export function getCurrentSetWeek(set: TftSet = getActiveSet()): { label: string; start: number; end: number; weekNumber: number } {
  const now = nowMs();
  let start = set.start;
  let i = 1;
  while (start + WEEK_MS <= now && start + WEEK_MS < set.end) {
    start += WEEK_MS;
    i++;
  }
  return {
    label: `Week ${i}`,
    start,
    end: Math.min(start + WEEK_MS, set.end),
    weekNumber: i,
  };
}

// Returns all past/current set-weeks for the given set. For the active set this
// stops at the current week; for a finished (archived) set `now` is past its end,
// so every week through set.end is returned.
export function getSetWeeks(set: TftSet = getActiveSet()): { label: string; start: number; end: number; weekNumber: number }[] {
  const weeks: { label: string; start: number; end: number; weekNumber: number }[] = [];
  let start = set.start;
  let i = 1;
  const now = nowMs();
  while (start < set.end && start <= now) {
    const end = Math.min(start + WEEK_MS, set.end);
    weeks.push({ label: `Week ${i}`, start, end, weekNumber: i });
    start += WEEK_MS;
    i++;
  }
  return weeks;
}

// Build an internal href carrying the tracker's URL params (set + tab) so the
// selected set and week persist across navigation. Null/empty params are omitted.
export function buildHref(
  pathname: string,
  params: { set?: number | string | null; tab?: string | number | null },
): string {
  const sp = new URLSearchParams();
  if (params.set != null && params.set !== "") sp.set("set", String(params.set));
  if (params.tab != null && params.tab !== "") sp.set("tab", String(params.tab));
  const qs = sp.toString();
  return qs ? `${pathname}?${qs}` : pathname;
}

// ── Rank Utilities ───────────────────────────────────────────────

const RANK_TIER_BASE: Record<string, number> = {
  IRON: 0, BRONZE: 400, SILVER: 800, GOLD: 1200,
  PLATINUM: 1600, EMERALD: 2000, DIAMOND: 2400,
  MASTER: 2800, GRANDMASTER: 3200, CHALLENGER: 3600,
};

const RANK_DIV_OFFSET: Record<string, number> = {
  IV: 0, III: 100, II: 200, I: 300,
};

// Convert a tier+rank+LP combination into a single numeric value for comparisons.
export function rankToLP(tier: string, rank: string, lp: number): number {
  return (RANK_TIER_BASE[tier.toUpperCase()] ?? 0) + (RANK_DIV_OFFSET[rank.toUpperCase()] ?? 0) + lp;
}

const MASTER_PLUS = ["MASTER", "GRANDMASTER", "CHALLENGER"];

// Short display string for rank sub-lines, e.g. "Diamond II 47 LP" or "Master 185 LP".
export function formatRankShort(tier: string, rank: string, lp: number): string {
  const t = tier.charAt(0).toUpperCase() + tier.slice(1).toLowerCase();
  if (MASTER_PLUS.includes(tier.toUpperCase())) {
    return `${t} ${lp} LP`;
  }
  return `${t} ${rank} ${lp} LP`;
}

const TIER_ABBR: Record<string, string> = {
  IRON: "I", BRONZE: "B", SILVER: "S", GOLD: "G",
  PLATINUM: "P", EMERALD: "E", DIAMOND: "D",
  MASTER: "M", GRANDMASTER: "GM", CHALLENGER: "C",
};

const DIV_NUM: Record<string, string> = { I: "1", II: "2", III: "3", IV: "4" };

// Compact rank abbreviation for tight spaces, e.g. "I4 30LP", "D2 47LP", "M 185LP".
export function formatRankAbbr(tier: string, rank: string, lp: number): string {
  const t = TIER_ABBR[tier.toUpperCase()] ?? tier[0];
  if (MASTER_PLUS.includes(tier.toUpperCase())) {
    return `${t} ${lp}LP`;
  }
  const d = DIV_NUM[rank.toUpperCase()] ?? rank;
  return `${t}${d} ${lp}LP`;
}

// ── Formatters ───────────────────────────────────────────────────

// Full: "1d 23h 24m"
export function formatPlaytime(seconds: number): string {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (hours >= 24) {
    const days = Math.floor(hours / 24);
    const remainingHours = hours % 24;
    return `${days}d ${remainingHours}h ${minutes}m`;
  }
  return `${hours}h ${minutes}m`;
}

// Hours + minutes, no day conversion: "72h 24m"
export function formatPlaytimeHours(seconds: number): string {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return `${hours}h ${minutes}m`;
}

// Shortest: total hours only: "72h"
export function formatPlaytimeShort(seconds: number): string {
  return `${Math.floor(seconds / 3600)}h`;
}

// With seconds — used as tooltip detail text
export function formatPlaytimeFull(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  if (h >= 24) {
    const d = Math.floor(h / 24);
    return `${d}d ${h % 24}h ${m}m ${s}s`;
  }
  return `${h}h ${m}m ${s}s`;
}

export function formatRank(tier?: string, rank?: string, lp?: number): string {
  if (!tier) return "Unranked";
  const t = tier.charAt(0) + tier.slice(1).toLowerCase();
  return `${t} ${rank ?? ""} ${lp != null ? `${lp} LP` : ""}`.trim();
}

export function percentOf(count: number, total: number): string {
  if (total === 0) return "0.0";
  return ((count / total) * 100).toFixed(1);
}

// ── Rank Colors ──────────────────────────────────────────────────
// Inspired by Riot's official rank imagery, tuned for readability on #0c141e.

export const RANK_COLORS: Record<string, string> = {
  IRON: "#9badb8",
  BRONZE: "#c8865a",
  SILVER: "#aabacb",
  GOLD: "#e5c587",
  PLATINUM: "#38d5c5",
  EMERALD: "#3dd490",
  DIAMOND: "#7ab5f5",
  MASTER: "#c084fc",
  GRANDMASTER: "#f07878",
  CHALLENGER: "#88e8f0",
};

export function getRankColor(tier?: string): string {
  if (!tier) return "rgba(208, 197, 181, 0.4)";
  return RANK_COLORS[tier.toUpperCase()] ?? "rgba(208, 197, 181, 0.4)";
}

/**
 * Returns a color for a 1-based rank position, smoothly interpolating
 * from brand gold (#e5c587) to a dim slate across `total` items.
 * Hue stays on gold through the first half, then fades to neutral.
 */
export function getLeaderboardColor(rank: number, total: number): string {
  if (total <= 1) return "#e5c587";
  const t = (rank - 1) / (total - 1); // 0 → 1
  // Hue stays on gold (41°) then jumps late to cool neutral (220°).
  // Saturation drops fast so mid-ranks are warm gray, not green.
  const h = 41 + Math.pow(t, 3) * (220 - 41);
  const s = 62 * Math.pow(1 - t, 2);  // 62% → 0% (fast drop)
  const l = 71 - t * 31;              // 71% → 40%
  return `hsl(${h.toFixed(0)}, ${s.toFixed(0)}%, ${l.toFixed(0)}%)`;
}

// ── Superlative Stats ───────────────────────────────────────────

export interface PlayerStatInput {
  puuid: string;
  gameName: string;
  tagLine: string;
  profileIconId?: number;
  matches: { placement: number; duration: number; timestamp: number }[];
  history: { date: string; tier: string; rank: string; lp: number }[];
  current?: { tier: string; rank: string; lp: number } | null;
}

export interface PlayerStat {
  player: PlayerStatInput;
  games: number;
  firsts: number;
  winRate: number;
  top4Rate: number;
  time: number;
  lpDiff: number | null;
  lpPerGame: number | null;
}

export function computePlayerStats(
  players: PlayerStatInput[],
  window: { start: number; end: number },
): PlayerStat[] {
  return players.map((p) => {
    const scoped = p.matches.filter((m) => m.timestamp >= window.start && m.timestamp < window.end);
    const games = scoped.length;
    const firsts = scoped.filter((m) => m.placement === 1).length;
    const top4 = scoped.filter((m) => m.placement <= 4).length;
    const time = scoped.reduce((s, m) => s + m.duration, 0);
    const top4Rate = games > 0 ? (top4 / games) * 100 : 0;

    const snaps = p.history
      .filter((h) => {
        const t = new Date(h.date).getTime();
        return t >= window.start && t < window.end;
      })
      .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());

    // Use current rank as the "end" point when available, so LP gain works
    // even with only 1 history snapshot (e.g. early in the set / app launch).
    const endLP = p.current
      ? rankToLP(p.current.tier, p.current.rank, p.current.lp)
      : snaps.length >= 2
        ? rankToLP(snaps[snaps.length - 1].tier, snaps[snaps.length - 1].rank, snaps[snaps.length - 1].lp)
        : null;
    const lpDiff =
      snaps.length >= 1 && endLP !== null
        ? endLP - rankToLP(snaps[0].tier, snaps[0].rank, snaps[0].lp)
        : null;
    const lpPerGame = lpDiff !== null && games > 0 ? lpDiff / games : null;

    const winRate = games > 0 ? (firsts / games) * 100 : 0;

    return { player: p, games, firsts, winRate, top4Rate, time, lpDiff, lpPerGame };
  });
}

export type SuperlativeCategory = {
  slug: string;
  title: string;
  label: (isSet: boolean, weekNumber?: number, setLabel?: string) => string;
  key: keyof Pick<PlayerStat, "games" | "firsts" | "winRate" | "top4Rate" | "time" | "lpDiff" | "lpPerGame">;
  format: (v: number) => string;
  filter: (s: PlayerStat) => boolean;
};

export const SUPERLATIVE_CATEGORIES: SuperlativeCategory[] = [
  { slug: "games",            title: "Most Games Played",      label: (s, w, setLabel = SET_LABEL) => s ? `Most Games Played ${setLabel}` : `Most Games Played ${w ? `Week ${w}` : "This Week"}`,           key: "games",     format: (v) => String(v),                                      filter: (s) => s.games > 0 },
  { slug: "top4-rate",        title: "Best Top 4 Rate", label: (s, w, setLabel = SET_LABEL) => s ? `Best Top 4 Rate ${setLabel}` : `Best Top 4 Rate ${w ? `Week ${w}` : "This Week"}`,     key: "top4Rate",  format: (v) => `${v.toFixed(1)}%`,                             filter: (s) => s.games > 0 },
  { slug: "win-rate",         title: "Best Win Rate",   label: (s, w, setLabel = SET_LABEL) => s ? `Best Win Rate ${setLabel}` : `Best Win Rate ${w ? `Week ${w}` : "This Week"}`,         key: "winRate",   format: (v) => `${v.toFixed(1)}%`,                             filter: (s) => s.games > 0 },
  { slug: "playtime",         title: "Most Playtime",   label: (s, w, setLabel = SET_LABEL) => s ? `Most Playtime ${setLabel}` : `Most Playtime ${w ? `Week ${w}` : "This Week"}`,         key: "time",      format: (v) => formatPlaytime(v),                              filter: (s) => s.time > 0 },
  { slug: "highest-lp",       title: "Most LP Gained",  label: (s, w, setLabel = SET_LABEL) => s ? `Most LP Gained ${setLabel}` : `Most LP Gained ${w ? `Week ${w}` : "This Week"}`,       key: "lpDiff",    format: (v) => `${v >= 0 ? "+" : ""}${v} LP`,                  filter: (s) => s.lpDiff !== null },
  { slug: "best-lp-per-game", title: "Avg LP Per Game",  label: (s, w, setLabel = SET_LABEL) => s ? `Avg LP Per Game ${setLabel}` : `Avg LP Per Game ${w ? `Week ${w}` : "This Week"}`,       key: "lpPerGame", format: (v) => `${v >= 0 ? "+" : ""}${v.toFixed(1)} LP/game`,  filter: (s) => s.lpPerGame !== null },
];

export function findLeader(stats: PlayerStat[], cat: SuperlativeCategory): PlayerStat | null {
  const eligible = stats.filter(cat.filter);
  if (eligible.length === 0) return null;
  return eligible.reduce((best, cur) => {
    const bv = best[cat.key], cv = cur[cat.key];
    if (bv === null) return cur;
    if (cv === null) return best;
    if ((cv as number) > (bv as number)) return cur;
    if ((cv as number) === (bv as number) && cur.player.gameName < best.player.gameName) return cur;
    return best;
  });
}
