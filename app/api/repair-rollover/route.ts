import { NextResponse } from "next/server";
import {
  getTrackedPlayers,
  getPlayerCurrent,
  getPlayerHistory,
  setPlayerCurrent,
  setPlayerHistory,
  type HistorySnapshot,
  type PlayerCurrentStats,
} from "@/lib/kv";
import { isMockMode } from "@/lib/mock";
import { SETS, getActiveSet } from "@/lib/utils";

export const maxDuration = 60;

// One-off repair for a late SETS registry update. If the new set launches before
// its entry is added, sync keeps writing to the *previous* set's namespace and
// stores the new ladder's ranks there: post-reset snapshots get appended to
// history, and `current` is overwritten (or deleted, for players who haven't
// finished placements yet). Matches are unaffected because the
// tft_set_number guard rejects them.
//
// Repairs the set right before the active one:
// - history: drops snapshots dated on/after the active set's start whose
//   wins+losses fell below the last pre-rollover snapshot. Ranked W/L only grows
//   within a set, so a drop means Riot's ladder reset.
// - current: rebuilt from the last surviving snapshot unless the stored value
//   is still plausibly from the old set (W/L not below that snapshot).
//
// GET = dry run (reports changes, writes nothing). POST = apply. Idempotent.

interface PlayerRepair {
  puuid: string;
  name: string;
  droppedSnapshots: HistorySnapshot[];
  keptPostRolloverSnapshots: HistorySnapshot[];
  currentBefore: PlayerCurrentStats | null;
  currentAfter: PlayerCurrentStats | null;
  currentChanged: boolean;
  note?: string;
}

const games = (s: { wins: number; losses: number }) => s.wins + s.losses;

async function run(apply: boolean) {
  if (isMockMode()) {
    return NextResponse.json({ error: "Repair is a no-op in mock mode" }, { status: 400 });
  }

  const activeSet = getActiveSet();
  const ordered = [...SETS].sort((a, b) => a.start - b.start);
  const prevSet = ordered[ordered.findIndex((s) => s.number === activeSet.number) - 1];
  if (!prevSet) {
    return NextResponse.json({ error: `No set before active set ${activeSet.number}` }, { status: 400 });
  }
  // History dates are UTC yyyy-mm-dd (see appendPlayerHistory callers).
  const rolloverDate = new Date(activeSet.start).toISOString().slice(0, 10);

  const players = await getTrackedPlayers();
  const results: PlayerRepair[] = [];

  for (const p of players) {
    const [history, currentBefore] = await Promise.all([
      getPlayerHistory(p.puuid, prevSet.number),
      getPlayerCurrent(p.puuid, prevSet.number),
    ]);

    const kept: HistorySnapshot[] = [];
    const dropped: HistorySnapshot[] = [];
    const keptPost: HistorySnapshot[] = [];
    let baseline: HistorySnapshot | null = null;
    for (const snap of history) {
      if (snap.date < rolloverDate) {
        kept.push(snap);
        baseline = snap;
        continue;
      }
      if (baseline && games(snap) < games(baseline)) {
        dropped.push(snap);
      } else {
        kept.push(snap);
        keptPost.push(snap);
        baseline = snap;
      }
    }

    const last = kept[kept.length - 1] ?? null;
    let currentAfter = currentBefore;
    let note: string | undefined;
    if (!last) {
      note = "No surviving history; current left unchanged";
    } else if (!currentBefore || games(currentBefore) < games(last)) {
      currentAfter = {
        tier: last.tier,
        rank: last.rank,
        lp: last.lp,
        wins: last.wins,
        losses: last.losses,
        lastUpdated: new Date(`${last.date}T00:00:00Z`).toISOString(),
      };
    }
    const currentChanged = currentAfter !== currentBefore;

    if (apply) {
      if (dropped.length) await setPlayerHistory(p.puuid, prevSet.number, kept);
      if (currentChanged && currentAfter) await setPlayerCurrent(p.puuid, prevSet.number, currentAfter);
    }

    results.push({
      puuid: p.puuid,
      name: p.gameName ?? p.puuid,
      droppedSnapshots: dropped,
      keptPostRolloverSnapshots: keptPost,
      currentBefore,
      currentAfter,
      currentChanged,
      ...(note ? { note } : {}),
    });
  }

  return NextResponse.json({
    applied: apply,
    repairedSet: prevSet.number,
    rolloverDate,
    playersChanged: results.filter((r) => r.droppedSnapshots.length || r.currentChanged).length,
    results,
  });
}

export async function GET() {
  return run(false);
}

export async function POST() {
  return run(true);
}
