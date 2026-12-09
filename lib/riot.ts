const RIOT_API_KEY = process.env.RIOT_API_KEY ?? "";

const REGIONAL_HOST = "https://americas.api.riotgames.com";
const PLATFORM_HOST = "https://na1.api.riotgames.com";

export class RateLimitError extends Error {
  readonly retryAfterMs: number;
  constructor(retryAfterSec: number) {
    super(`Riot API rate limited — retry after ${retryAfterSec}s`);
    this.name = "RateLimitError";
    this.retryAfterMs = (retryAfterSec + 1) * 1000;
  }
}

async function riotFetch<T>(url: string, retries = 3, deadlineMs?: number): Promise<T> {
  const res = await fetch(url, {
    headers: { "X-Riot-Token": RIOT_API_KEY },
  });

  if (res.status === 429) {
    const retryAfter = parseInt(res.headers.get("Retry-After") ?? "5", 10);
    const sleepMs = (retryAfter + 1) * 1000;
    // Retry if we have attempts left and enough time budget
    if (retries > 0 && (deadlineMs === undefined || Date.now() + sleepMs <= deadlineMs)) {
      await delay(sleepMs);
      return riotFetch<T>(url, retries - 1, deadlineMs);
    }
    throw new RateLimitError(retryAfter);
  }

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Riot API ${res.status}: ${text}`);
  }
  return res.json() as Promise<T>;
}

// Small delay to respect rate limits when making sequential calls
export function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// --- Account ---

interface RiotAccount {
  puuid: string;
  gameName: string;
  tagLine: string;
}

export async function getAccountByRiotId(
  gameName: string,
  tagLine: string
): Promise<RiotAccount> {
  return riotFetch<RiotAccount>(
    `${REGIONAL_HOST}/riot/account/v1/accounts/by-riot-id/${encodeURIComponent(gameName)}/${encodeURIComponent(tagLine)}`
  );
}

// --- Summoner ---

interface SummonerDTO {
  id: string;
  accountId: string;
  puuid: string;
  profileIconId: number;
  summonerLevel: number;
  revisionDate: number;
}

export async function getSummonerByPuuid(puuid: string): Promise<SummonerDTO> {
  return riotFetch<SummonerDTO>(
    `${PLATFORM_HOST}/tft/summoner/v1/summoners/by-puuid/${puuid}`
  );
}

// --- League ---
// Uses /tft/league/v1/by-puuid/{puuid} — no summoner ID needed.

export interface LeagueEntry {
  puuid: string;
  leagueId: string;
  queueType: string;
  tier: string;
  rank: string;
  leaguePoints: number;
  wins: number;
  losses: number;
}

export async function getLeagueEntries(
  puuid: string,
  deadlineMs?: number,
): Promise<LeagueEntry[]> {
  return riotFetch<LeagueEntry[]>(
    `${PLATFORM_HOST}/tft/league/v1/by-puuid/${puuid}`,
    3,
    deadlineMs,
  );
}

// --- Matches ---
//
// The time filter is `startTime` (camelCase, epoch SECONDS) — TFT match-v1
// follows match-v5's naming. Riot silently ignores unknown query params rather
// than erroring, so a misspelling here does not fail: it returns the player's
// entire career instead of the current set. That is not a small overshoot. It
// once returned 911 IDs for a two-day-old set, and every one of them was
// fetched and discarded by the tft_set_number guard, which burned the whole
// sync budget and the rate-limit allowance on one player.

export async function getMatchIds(
  puuid: string,
  count = 100,
  startTime?: number,
): Promise<string[]> {
  const params = new URLSearchParams({ start: "0", count: String(count) });
  if (startTime != null) params.set("startTime", String(startTime));
  return riotFetch<string[]>(
    `${REGIONAL_HOST}/tft/match/v1/matches/by-puuid/${puuid}/ids?${params}`
  );
}

// Fetch all match IDs by paginating through the API.
// Pass startTime (Unix seconds) to scope to a specific time window.
// startTime / endTime are epoch seconds. endTime bounds the window for archived
// sets, so newer-set games can't crowd the archived set's matches out.
export async function getAllMatchIds(puuid: string, startTime?: number, deadlineMs?: number, endTime?: number): Promise<string[]> {
  const all: string[] = [];
  let start = 0;
  const pageSize = 100;
  while (true) {
    if (deadlineMs !== undefined && Date.now() > deadlineMs) break;
    const params = new URLSearchParams({ start: String(start), count: String(pageSize) });
    if (startTime != null) params.set("startTime", String(startTime));
    if (endTime != null) params.set("endTime", String(endTime));
    const batch = await riotFetch<string[]>(
      `${REGIONAL_HOST}/tft/match/v1/matches/by-puuid/${puuid}/ids?${params}`,
      3,
      deadlineMs,
    );
    if (batch.length === 0) break;
    all.push(...batch);
    if (batch.length < pageSize) break;
    start += pageSize;
    await delay(150);
  }
  return all;
}

interface MatchParticipant {
  puuid: string;
  placement: number;
  time_eliminated: number;
  last_round: number;
}

interface MatchInfo {
  game_datetime: number;
  game_length: number;
  participants: MatchParticipant[];
  tft_set_number: number;
  queue_id?: number;     // 1100 = Ranked, 1090 = Normal, 1130 = Hyper Roll, 1160 = Double Up
  tft_game_type?: string; // "standard" | "turbo" (Hyper Roll) | "pairs" (Double Up) | "choncc"
}

export interface MatchDetail {
  metadata: { match_id: string; participants: string[] };
  info: MatchInfo;
}

export async function getMatch(matchId: string, deadlineMs?: number): Promise<MatchDetail> {
  return riotFetch<MatchDetail>(
    `${REGIONAL_HOST}/tft/match/v1/matches/${matchId}`,
    3,
    deadlineMs,
  );
}
