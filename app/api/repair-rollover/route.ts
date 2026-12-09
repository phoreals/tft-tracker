import { NextResponse } from "next/server";
import {
  getTrackedPlayers,
  getPlayerCurrent,
  getPlayerHistory,
  setPlayerCurrent,
  clearPlayerCurrent,
  setPlayerHistory,
  type HistorySnapshot,
  type PlayerCurrentStats,
} from "@/lib/kv";
import { isMockMode } from "@/lib/mock";
import { SETS, getActiveSet, type TftSet } from "@/lib/utils";

export const maxDuration = 60;

// One-off repair for set-boundary mistakes in the SETS registry. Whichever set
// getActiveSet() returns is where sync writes, so a wrong boundary files one
// set's ranked data under another:
//
// - Start too EARLY (Set 18 was first registered as starting 07-30, fixed to
//   08-26): the old set's last weeks of rank snapshots land in the new set's
//   history, and the old set's archive freezes early.
// - Entry added LATE (Set 19 launched 12-02, registered 12-04): the new
//   ladder's ranks land in the old set's history/current; players still in
//   placements get the old set's current deleted.
//
// Matches are not touched (the tft_set_number guard rejects other sets); fill
// those gaps with POST /api/sync/{puuid}?set=N afterwards.
//
// Steps, per player, over every started set (oldest first):
// 1. Misfiled: snapshots dated before a set's start move to the previous set
//    (merged by date; the previous set's own entry wins on a clash).
// 2. Reset: in the set before the active one, snapshots dated on/after the
//    active set's start are dropped if wins+losses fell below the last earlier
//    snapshot (ranked W/L only grows within a set, so a drop = ladder reset).
// 3. Current, archived sets only: rebuilt from the last surviving snapshot unless
//    the stored value's W/L is not below it. No snapshots at all = never placed
//    that set, so current is cleared (Unranked). The active set is left to sync.
//
// GET = dry run (reports changes, writes nothing). POST = apply. Idempotent.

interface SetChange {
  set: number;
  movedOut: HistorySnapshot[];   // misfiled here, moved to the previous set
  movedIn: HistorySnapshot[];    // received from the next set
  dropped: HistorySnapshot[];    // post-reset snapshots removed
  keptPostRollover: HistorySnapshot[]; // dated after the next set's start but kept—review these
  currentBefore: PlayerCurrentStats | null;
  currentAfter: PlayerCurrentStats | null;
}

const games = (s: { wins: number; losses: number }) => s.wins + s.losses;
// History dates are UTC yyyy-mm-dd (see appendPlayerHistory callers).
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const sameStats = (a: PlayerCurrentStats | null, b: PlayerCurrentStats | null) =>
  a === b || (!!a && !!b && a.tier === b.tier && a.rank === b.rank && a.lp === b.lp && a.wins === b.wins && a.losses === b.losses);

async function run(apply: boolean) {
  if (isMockMode()) {
    return NextResponse.json({ error: "Repair is a no-op in mock mode" }, { status: 400 });
  }

  const activeSet = getActiveSet();
  const sets: TftSet[] = SETS.filter((s) => s.start <= activeSet.start).sort((a, b) => a.start - b.start);
  // The oldest set reads legacy un-namespaced keys as a fallback; clearing its
  // namespaced current would let that fallback resurrect a stale value.
  const legacySet = sets[0]?.number;

  const players = await getTrackedPlayers();
  const results: { puuid: string; name: string; changes: SetChange[] }[] = [];

  for (const p of players) {
    const hist = new Map<number, HistorySnapshot[]>();
    const cur = new Map<number, PlayerCurrentStats | null>();
    await Promise.all(sets.map(async (s) => {
      const [h, c] = await Promise.all([getPlayerHistory(p.puuid, s.number), getPlayerCurrent(p.puuid, s.number)]);
      hist.set(s.number, [...h].sort((a, b) => a.date.localeCompare(b.date)));
      cur.set(s.number, c);
    }));
    const change = new Map<number, SetChange>(sets.map((s) => [s.number, {
      set: s.number, movedOut: [], movedIn: [], dropped: [], keptPostRollover: [],
      currentBefore: cur.get(s.number) ?? null, currentAfter: cur.get(s.number) ?? null,
    }]));

    // 1. Misfiled pre-start snapshots → previous set.
    for (let i = 1; i < sets.length; i++) {
      const prev = sets[i - 1], s = sets[i];
      const startDay = dayOf(s.start);
      const h = hist.get(s.number)!;
      const misfiled = h.filter((x) => x.date < startDay);
      if (!misfiled.length) continue;
      hist.set(s.number, h.filter((x) => x.date >= startDay));
      const prevH = hist.get(prev.number)!;
      const prevDates = new Set(prevH.map((x) => x.date));
      const incoming = misfiled.filter((x) => !prevDates.has(x.date));
      hist.set(prev.number, [...prevH, ...incoming].sort((a, b) => a.date.localeCompare(b.date)));
      change.get(s.number)!.movedOut.push(...misfiled);
      change.get(prev.number)!.movedIn.push(...incoming);
    }

    // 2. Post-reset snapshots in the set before the active one.
    if (sets.length >= 2) {
      const prev = sets[sets.length - 2];
      const rolloverDay = dayOf(activeSet.start);
      const kept: HistorySnapshot[] = [];
      let baseline: HistorySnapshot | null = null;
      for (const snap of hist.get(prev.number)!) {
        if (snap.date < rolloverDay) { kept.push(snap); baseline = snap; continue; }
        if (!baseline || games(snap) < games(baseline)) {
          // No pre-rollover baseline means the player never placed in this set,
          // so anything after the rollover can only be the new ladder.
          change.get(prev.number)!.dropped.push(snap);
        } else {
          kept.push(snap);
          change.get(prev.number)!.keptPostRollover.push(snap);
          baseline = snap;
        }
      }
      hist.set(prev.number, kept);
    }

    // 3. Rebuild current for archived sets.
    for (const s of sets) {
      if (s.number === activeSet.number) continue;
      const c = change.get(s.number)!;
      const h = hist.get(s.number)!;
      const last = h[h.length - 1];
      if (!last) {
        if (s.number !== legacySet) c.currentAfter = null;
      } else if (!c.currentBefore || games(c.currentBefore) < games(last)) {
        c.currentAfter = {
          tier: last.tier, rank: last.rank, lp: last.lp, wins: last.wins, losses: last.losses,
          lastUpdated: new Date(`${last.date}T00:00:00Z`).toISOString(),
        };
      }
    }

    const changes = [...change.values()].filter(
      (c) => c.movedOut.length || c.movedIn.length || c.dropped.length || !sameStats(c.currentBefore, c.currentAfter),
    );

    if (apply) {
      for (const c of changes) {
        if (c.movedOut.length || c.movedIn.length || c.dropped.length) {
          await setPlayerHistory(p.puuid, c.set, hist.get(c.set)!);
        }
        if (!sameStats(c.currentBefore, c.currentAfter)) {
          if (c.currentAfter) await setPlayerCurrent(p.puuid, c.set, c.currentAfter);
          else await clearPlayerCurrent(p.puuid, c.set);
        }
      }
    }

    results.push({ puuid: p.puuid, name: p.gameName ?? p.puuid, changes });
  }

  return NextResponse.json({
    applied: apply,
    activeSet: activeSet.number,
    playersChanged: results.filter((r) => r.changes.length).length,
    results,
  });
}

export async function GET() {
  return run(false);
}

export async function POST() {
  return run(true);
}
