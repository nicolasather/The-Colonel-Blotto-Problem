/**
 * Shared types for The Colonel Blotto Problem.
 *
 * These shapes are the single source of truth used by the pure game
 * engine (src/engine/blotto.ts), the room server (src/server/), and —
 * mirrored as JSON — the browser client in public/app.js.
 */

/** Static setup of a game: k players, n castles with values a[i], m soldiers each. */
export interface GameConfig {
  /** Number of players (k >= 2). */
  playerCount: number;
  /** Castle values a[1..n] in contest order; each is a positive integer. */
  castleValues: number[];
  /** Soldiers (m) each player starts with. */
  soldiersPerPlayer: number;
}

/** Result of one resolved castle contest. */
export interface RoundResult {
  /** 0-based index of the contested castle. */
  castleIndex: number;
  /** Points the castle was worth (a[castleIndex]). */
  castleValue: number;
  /** Troops each participant sent to this castle (revealed after resolution). */
  submissions: Record<string, number>;
  /** Highest submission M among the participants. */
  maxTroops: number;
  /**
   * Player(s) who sent exactly M troops: exactly one entry for a sole win,
   * two or more entries for a tie at the top.
   */
  coWinners: string[];
  /** Points awarded to each participant (0 for everyone who did not top). */
  pointsAwarded: Record<string, number>;
  /** Troops deducted from each participant (0 for a sole winner, who keeps them). */
  deductions: Record<string, number>;
}

export type GamePhase = 'playing' | 'ended';

/** Full authoritative engine state. Never sent to clients as-is. */
export interface GameState {
  config: GameConfig;
  players: PlayerState[];
  phase: GamePhase;
  /** 0-based index of the castle currently being contested (= n once all are done). */
  castleIndex: number;
  /** Current-round submissions, keyed by player id. Hidden until the round locks. */
  submissions: Record<string, number>;
  /** Previous round's submissions (1-step memory), or null before round 2. */
  previousSubmissions: Record<string, number> | null;
  /** Most recently resolved round, or null before round 1 resolves. */
  lastRound: RoundResult | null;
}

export interface PlayerState {
  id: string;
  name: string;
  soldiers: number;
  score: number;
}

/** View phases: the lobby exists only in the server layer, before start. */
export type ViewPhase = 'lobby' | GamePhase;

/** Per-player summary inside a PlayerView. Never carries current submissions. */
export interface PlayerViewPlayer {
  id: string;
  name: string;
  soldiers: number;
  score: number;
  /** Whether this player has locked a submission for the current round. */
  submitted: boolean;
  isYou: boolean;
}

/** The viewing player's own summary (null for the public/anonymous view). */
export interface PlayerViewYou {
  playerId: string;
  soldiers: number;
  score: number;
}

export interface Standing {
  playerId: string;
  name: string;
  score: number;
  soldiers: number;
}

/**
 * Everything one client is allowed to see. Current-round submissions are
 * never included — only the previous round's (1-step memory rule).
 */
export interface PlayerView {
  roomCode: string;
  phase: ViewPhase;
  config: GameConfig;
  /** 0-based index of the castle being contested (next one, while playing). */
  castleIndex: number;
  /** Value of the current castle, or null when no castle is being contested. */
  currentCastleValue: number | null;
  players: PlayerViewPlayer[];
  you: PlayerViewYou | null;
  submittedCount: number;
  /** Players still able to submit (soldiers > 0). */
  activeCount: number;
  /** Previous round's submissions; null in round 1. */
  previousSubmissions: Record<string, number> | null;
  lastRound: RoundResult | null;
  /** Final ranking, populated only once the game has ended. */
  standings: Standing[] | null;
  /** Player id(s) with the highest final score; empty until the game ends. */
  winners: string[];
}
