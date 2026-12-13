/**
 * Pure game engine (referee) for the Colonel Blotto variant.
 *
 * Rules:
 *  - k >= 2 players each start with m soldiers; n castles carry values a[i].
 *  - Castles are contested one at a time, exactly once each, in order.
 *  - Each round, every player who still has soldiers simultaneously sends
 *    x troops (1 <= x <= own soldiers) to the current castle.
 *  - Let M be the largest submission and c how many players sent exactly M:
 *      c == 1: the sole leader takes all a[j] points and KEEPS their troops;
 *              everyone else loses every troop they sent.
 *      c >= 2: each tied leader takes floor(a[j] / c) points and loses their
 *              M troops; everyone else takes 0 and loses their submission.
 *  - 1-step memory: a view exposes only the *previous* round's submissions.
 *  - The game ends when all n castles are resolved or every player is broke;
 *    the highest score wins (ties share the win).
 *
 * Every function is pure (inputs are never mutated) and free of I/O, so the
 * rules are trivial to unit-test and to change.
 */
import type {
  GameConfig,
  GameState,
  PlayerState,
  PlayerView,
  RoundResult,
  Standing,
} from '../shared/types';

export type { GameConfig, GameState, PlayerState, PlayerView, RoundResult };

/** Validation problem with a config alone, or an illegal move. */
export interface SubmissionVerdict {
  ok: boolean;
  error: string;
}

const MAX_PLAYERS = 20;
const MAX_CASTLES = 100;
const MAX_CASTLE_VALUE = 100000;
const MAX_SOLDIERS = 1000000;

/** Deterministic engine-side player ids: p1, p2, ... in seat order. */
function enginePlayerId(index: number): string {
  return `p${index + 1}`;
}

/**
 * Returns a list of human-readable problems with a config (empty = valid).
 * Bounds keep a hostile or buggy client from creating absurd rooms.
 */
export function validateConfig(config: GameConfig): string[] {
  const errors: string[] = [];
  if (config === null || typeof config !== 'object') {
    return ['config is required'];
  }
  const { playerCount, castleValues, soldiersPerPlayer } = config;

  if (!Number.isInteger(playerCount)) {
    errors.push('playerCount must be an integer');
  } else if (playerCount < 2) {
    errors.push('playerCount must be at least 2');
  } else if (playerCount > MAX_PLAYERS) {
    errors.push(`playerCount must be at most ${MAX_PLAYERS}`);
  }

  if (!Array.isArray(castleValues) || castleValues.length === 0) {
    errors.push('castleValues must be a non-empty array');
  } else {
    if (castleValues.length > MAX_CASTLES) {
      errors.push(`castleValues must contain at most ${MAX_CASTLES} castles`);
    }
    if (!castleValues.every((v) => Number.isInteger(v))) {
      errors.push('castleValues must all be integers');
    } else if (!castleValues.every((v) => v >= 1 && v <= MAX_CASTLE_VALUE)) {
      errors.push(`each castle value must be between 1 and ${MAX_CASTLE_VALUE}`);
    }
  }

  if (!Number.isInteger(soldiersPerPlayer)) {
    errors.push('soldiersPerPlayer must be an integer');
  } else if (soldiersPerPlayer < 1) {
    errors.push('soldiersPerPlayer must be at least 1');
  } else if (soldiersPerPlayer > MAX_SOLDIERS) {
    errors.push(`soldiersPerPlayer must be at most ${MAX_SOLDIERS}`);
  }

  return errors;
}

/** Creates a fresh game in castle #1 with every player at full strength. */
export function createGame(config: GameConfig, names: string[]): GameState {
  const errors = validateConfig(config);
  if (errors.length > 0) {
    throw new Error(errors.join('; '));
  }
  if (!Array.isArray(names) || names.length !== config.playerCount) {
    throw new Error(
      `expected exactly ${config.playerCount} player names, got ${
        Array.isArray(names) ? names.length : 'none'
      }`,
    );
  }
  const players: PlayerState[] = names.map((rawName, index) => {
    const name = typeof rawName === 'string' ? rawName.trim() : '';
    return {
      id: enginePlayerId(index),
      name: name.length > 0 ? name : `Player ${index + 1}`,
      soldiers: config.soldiersPerPlayer,
      score: 0,
    };
  });
  return {
    config: {
      playerCount: config.playerCount,
      castleValues: [...config.castleValues],
      soldiersPerPlayer: config.soldiersPerPlayer,
    },
    players,
    phase: 'playing',
    castleIndex: 0,
    submissions: {},
    previousSubmissions: null,
    lastRound: null,
  };
}

function findPlayer(state: GameState, playerId: string): PlayerState | undefined {
  return state.players.find((p) => p.id === playerId);
}

/** Players who may still act this round: playing phase and soldiers > 0. */
function activePlayers(state: GameState): PlayerState[] {
  return state.phase === 'playing'
    ? state.players.filter((p) => p.soldiers > 0)
    : [];
}

/**
 * Checks a move without applying it. The room layer maps `ok: false` to a
 * 400 response carrying `error`.
 */
export function canSubmit(
  state: GameState,
  playerId: string,
  troops: number,
): SubmissionVerdict {
  const reject = (error: string): SubmissionVerdict => ({ ok: false, error });
  if (state.phase !== 'playing') {
    return reject('game is not in progress');
  }
  const player = findPlayer(state, playerId);
  if (!player) {
    return reject('unknown player');
  }
  if (!Number.isInteger(troops)) {
    return reject('troops must be an integer');
  }
  if (player.soldiers <= 0) {
    return reject('player has no soldiers left and cannot submit');
  }
  if (troops < 1) {
    return reject('troops must be at least 1');
  }
  if (troops > player.soldiers) {
    return reject('troops cannot exceed the soldiers you have left');
  }
  return { ok: true, error: '' };
}

/**
 * Records (or overwrites) a player's current-round submission.
 * Anyone may change their mind until the round locks.
 */
export function applySubmission(
  state: GameState,
  playerId: string,
  troops: number,
): GameState {
  const verdict = canSubmit(state, playerId, troops);
  if (!verdict.ok) {
    throw new Error(verdict.error);
  }
  return {
    ...state,
    submissions: { ...state.submissions, [playerId]: troops },
  };
}

/** True once every active player has locked a submission for this round. */
export function allActiveSubmitted(state: GameState): boolean {
  const active = activePlayers(state);
  return (
    active.length > 0 &&
    active.every((p) => state.submissions[p.id] !== undefined)
  );
}

/**
 * Resolves the current castle contest and advances the game.
 * Throws unless the round is fully submitted.
 */
export function resolveRound(state: GameState): GameState {
  if (state.phase !== 'playing') {
    throw new Error('game is not in progress');
  }
  if (!allActiveSubmitted(state)) {
    throw new Error('cannot resolve: not all active players have submitted');
  }

  const castleIndex = state.castleIndex;
  const castleValue = state.config.castleValues[castleIndex] ?? 0;
  const participants = activePlayers(state);
  const submissions: Record<string, number> = {};
  for (const p of participants) {
    submissions[p.id] = state.submissions[p.id] as number;
  }

  const maxTroops = Math.max(...Object.values(submissions));
  const coWinners = participants
    .filter((p) => submissions[p.id] === maxTroops)
    .map((p) => p.id);
  const soleWin = coWinners.length === 1;
  // Tie at the top: floor(a / c) each; the remainder points simply vanish.
  const pointsEach = soleWin
    ? castleValue
    : Math.floor(castleValue / coWinners.length);

  const pointsAwarded: Record<string, number> = {};
  const deductions: Record<string, number> = {};
  for (const p of participants) {
    const sent = submissions[p.id] as number;
    const isCoWinner = coWinners.includes(p.id);
    pointsAwarded[p.id] = isCoWinner ? pointsEach : 0;
    // A sole winner keeps every troop sent; everyone else spends theirs.
    deductions[p.id] = isCoWinner && soleWin ? 0 : sent;
  }

  const round: RoundResult = {
    castleIndex,
    castleValue,
    submissions,
    maxTroops,
    coWinners,
    pointsAwarded,
    deductions,
  };

  const players = state.players.map((p) => ({
    ...p,
    soldiers: p.soldiers - (deductions[p.id] ?? 0),
    score: p.score + (pointsAwarded[p.id] ?? 0),
  }));

  const nextCastleIndex = castleIndex + 1;
  const exhausted = players.every((p) => p.soldiers <= 0);
  const finished =
    nextCastleIndex >= state.config.castleValues.length || exhausted;

  return {
    ...state,
    players,
    phase: finished ? 'ended' : 'playing',
    castleIndex: nextCastleIndex,
    submissions: {},
    previousSubmissions: { ...submissions },
    lastRound: round,
  };
}

/** Final ranking (score desc, name asc for determinism) for an ended game. */
function computeStandings(state: GameState): Standing[] {
  return state.players
    .map((p) => ({
      playerId: p.id,
      name: p.name,
      score: p.score,
      soldiers: p.soldiers,
    }))
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
}

/**
 * Builds the only view a client may see. Guarantees:
 *  - current-round submissions are never included (only a boolean flag);
 *  - `previousSubmissions` holds just the immediately previous round
 *    (null during round 1), so older history is unreachable by design.
 */
export function buildPlayerView(
  state: GameState,
  viewerId: string | null,
  roomCode = '',
): PlayerView {
  const ended = state.phase === 'ended';
  const standings = ended ? computeStandings(state) : null;
  const topScore = standings && standings.length > 0 ? standings[0].score : null;
  const winners =
    ended && standings && topScore !== null
      ? standings.filter((s) => s.score === topScore).map((s) => s.playerId)
      : [];

  const viewer =
    viewerId !== null ? findPlayer(state, viewerId) : undefined;

  return {
    roomCode,
    phase: state.phase,
    config: {
      playerCount: state.config.playerCount,
      castleValues: [...state.config.castleValues],
      soldiersPerPlayer: state.config.soldiersPerPlayer,
    },
    castleIndex: state.castleIndex,
    currentCastleValue: ended
      ? null
      : (state.config.castleValues[state.castleIndex] ?? null),
    players: state.players.map((p) => ({
      id: p.id,
      name: p.name,
      soldiers: p.soldiers,
      score: p.score,
      submitted: state.submissions[p.id] !== undefined,
      isYou: viewer !== undefined && p.id === viewer.id,
    })),
    you: viewer
      ? { playerId: viewer.id, soldiers: viewer.soldiers, score: viewer.score }
      : null,
    submittedCount: state.players.filter(
      (p) => state.submissions[p.id] !== undefined,
    ).length,
    activeCount: activePlayers(state).length,
    previousSubmissions:
      state.previousSubmissions === null
        ? null
        : { ...state.previousSubmissions },
    lastRound: state.lastRound,
    standings,
    winners,
  };
}
