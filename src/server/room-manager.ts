import { randomBytes } from 'node:crypto';
import type {
  GameConfig,
  GameState,
  PlayerView,
  RoundResult,
} from '../shared/types';
import {
  allActiveSubmitted,
  applySubmission,
  buildPlayerView,
  canSubmit,
  createGame,
  resolveRound,
  validateConfig,
} from '../engine/blotto';

/** Error carrying an HTTP status code, mapped to a JSON response by server.ts. */
export class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}

/** Input accepted when a room is created (same shape as the HTTP body). */
export interface CreateRoomInput extends GameConfig {
  hostName: string;
}

interface PlayerSlot {
  /** Id handed out at join time; stable and externally visible everywhere. */
  lobbyId: string;
  /** Engine-assigned id once the game starts (internal translation only). */
  enginePlayerId: string | null;
  name: string;
  token: string;
}

interface Room {
  code: string;
  config: GameConfig;
  slots: PlayerSlot[];
  game: GameState | null;
  hostLobbyId: string;
  nextSlotNumber: number;
}

export interface JoinResult {
  roomCode: string;
  playerId: string;
  token: string;
  state: PlayerView;
}

export interface RoomResult {
  roomCode: string;
  state: PlayerView;
}

/**
 * Letters only, excluding I and O so codes are unambiguous when read aloud.
 * 6 chars from a 24-letter alphabet: 24^6 = 191M+ codes (~27.5 bits),
 * making brute-force room enumeration impractical for a casual game server.
 * MUST stay in sync with the client room-code input limit in public/app.js.
 */
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const CODE_LENGTH = 6;
const MAX_NAME_LENGTH = 24;
/** Characters that enable HTML/attribute injection in player names. */
const FORBIDDEN_NAME_CHARS = /[<>&"']/;

function generateRoomCode(rng: (n: number) => number): string {
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i += 1) {
    code += CODE_ALPHABET[Math.floor(rng(CODE_ALPHABET.length))];
  }
  return code;
}

function randomToken(): string {
  return randomBytes(16).toString('hex');
}

function validateName(raw: unknown, field: string): string {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new HttpError(400, `${field} is required`);
  }
  const name = raw.trim();
  if (name.length > MAX_NAME_LENGTH) {
    throw new HttpError(400, `${field} must be at most ${MAX_NAME_LENGTH} characters`);
  }
  if (FORBIDDEN_NAME_CHARS.test(name)) {
    throw new HttpError(400, `${field} must not contain < > & " or '`);
  }
  return name;
}

/**
 * Defensive pre-validation so malformed HTTP input produces a clean 400
 * instead of crashing the engine validator, then delegates the full rule
 * set to the engine's validateConfig.
 */
function sanitizeConfig(raw: unknown): GameConfig {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, 'config is required');
  }
  const candidate = raw as Record<string, unknown>;
  const errors: string[] = [];

  if (!Number.isInteger(candidate.playerCount)) {
    errors.push('playerCount must be an integer');
  }
  if (!Number.isInteger(candidate.soldiersPerPlayer)) {
    errors.push('soldiersPerPlayer must be an integer');
  }
  if (!Array.isArray(candidate.castleValues) || candidate.castleValues.length === 0) {
    errors.push('castleValues must be a non-empty array');
  } else if (!candidate.castleValues.every((v) => Number.isInteger(v))) {
    errors.push('castleValues must all be integers');
  }

  const config: GameConfig = {
    playerCount:
      typeof candidate.playerCount === 'number' ? candidate.playerCount : Number.NaN,
    castleValues: Array.isArray(candidate.castleValues)
      ? [...(candidate.castleValues as number[])]
      : [],
    soldiersPerPlayer:
      typeof candidate.soldiersPerPlayer === 'number'
        ? candidate.soldiersPerPlayer
        : Number.NaN,
  };

  try {
    errors.push(...validateConfig(config));
  } catch (err) {
    errors.push(err instanceof Error ? err.message : 'invalid config');
  }

  if (errors.length > 0) {
    throw new HttpError(400, errors.join('; '));
  }
  return config;
}

/** Engine-side id for a slot (falls back to the lobby id before start). */
function engineIdOf(slot: PlayerSlot): string {
  return slot.enginePlayerId ?? slot.lobbyId;
}

/**
 * In-memory room registry and lobby/game orchestration.
 *
 * The lobby (player list, names, tokens) is owned here; the pure engine
 * (src/engine/blotto) owns round rules and per-player view filtering.
 * When the host starts a room, lobby slots are mapped (in join order)
 * onto engine players created from the same names.
 *
 * Id policy: clients only ever see lobby ids (p1, p2, ...), issued at
 * join time. Engine ids stay internal; every PlayerView is translated
 * back to lobby ids at this boundary so the two id spaces can never
 * diverge from the client's point of view (players[], you,
 * previousSubmissions, lastRound, standings, winners all use lobby ids,
 * consistently).
 */
export class RoomManager {
  private readonly rooms = new Map<string, Room>();

  createRoom(hostName: string, config: GameConfig): JoinResult {
    const name = validateName(hostName, 'hostName');
    const safeConfig = sanitizeConfig(config);
    const code = this.freshCode();
    const room: Room = {
      code,
      config: safeConfig,
      slots: [],
      game: null,
      hostLobbyId: '',
      nextSlotNumber: 1,
    };
    const host = this.addSlot(room, name);
    room.hostLobbyId = host.lobbyId;
    this.rooms.set(code, room);
    return {
      roomCode: code,
      playerId: host.lobbyId,
      token: host.token,
      state: this.lobbyView(room, host),
    };
  }

  joinRoom(code: string, playerName: string): JoinResult {
    const room = this.getRoom(code);
    const name = validateName(playerName, 'playerName');
    if (room.game !== null) {
      throw new HttpError(409, 'game already started');
    }
    if (room.slots.length >= room.config.playerCount) {
      throw new HttpError(409, 'room is full');
    }
    const slot = this.addSlot(room, name);
    return {
      roomCode: room.code,
      playerId: slot.lobbyId,
      token: slot.token,
      state: this.lobbyView(room, slot),
    };
  }

  startRoom(code: string, playerId: string, token: string): RoomResult {
    const room = this.getRoom(code);
    const slot = this.authenticate(room, playerId, token);
    if (room.game !== null) {
      throw new HttpError(409, 'game already started');
    }
    if (slot.lobbyId !== room.hostLobbyId) {
      throw new HttpError(403, 'only the host can start the game');
    }
    if (room.slots.length < 2) {
      throw new HttpError(400, 'at least 2 players are required to start');
    }

    // The host may start before every slot is filled; the engine game
    // is created for exactly the players present.
    const effectiveConfig: GameConfig = {
      ...room.config,
      castleValues: [...room.config.castleValues],
      playerCount: room.slots.length,
    };
    let game: GameState;
    try {
      game = createGame(
        effectiveConfig,
        room.slots.map((s) => s.name),
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : 'could not start game';
      throw new HttpError(400, message);
    }
    room.slots.forEach((s, index) => {
      const enginePlayer = game.players[index];
      s.enginePlayerId = enginePlayer ? enginePlayer.id : s.lobbyId;
    });
    room.config = effectiveConfig;
    room.game = game;
    return { roomCode: room.code, state: this.gameView(room, slot) };
  }

  submit(code: string, playerId: string, token: string, troops: number): RoomResult {
    const room = this.getRoom(code);
    const slot = this.authenticate(room, playerId, token);
    if (room.game === null) {
      throw new HttpError(409, 'game has not started yet');
    }
    if (room.game.phase !== 'playing') {
      throw new HttpError(409, 'game is not in progress');
    }
    if (!Number.isInteger(troops)) {
      throw new HttpError(400, 'troops must be an integer');
    }
    const engineId = engineIdOf(slot);
    const verdict = canSubmit(room.game, engineId, troops);
    if (!verdict.ok) {
      throw new HttpError(400, verdict.error);
    }
    try {
      // Re-submitting before the round locks simply overwrites the
      // previous choice (applySubmission replaces the stored value).
      let next = applySubmission(room.game, engineId, troops);
      if (allActiveSubmitted(next)) {
        next = resolveRound(next);
      }
      room.game = next;
    } catch (err) {
      if (err instanceof HttpError) throw err;
      const message = err instanceof Error ? err.message : 'invalid submission';
      throw new HttpError(400, message);
    }
    return { roomCode: room.code, state: this.gameView(room, slot) };
  }

  /**
   * Per-player filtered view. With no credentials, returns the public
   * view (viewer = null): scores/soldiers and "has submitted" flags are
   * visible, but never another player's current-round submission.
   */
  getPlayerView(
    code: string,
    playerId?: string | null,
    token?: string | null,
  ): PlayerView {
    const room = this.getRoom(code);
    if (!playerId) {
      return room.game === null ? this.lobbyView(room, null) : this.gameView(room, null);
    }
    const slot = this.authenticate(room, playerId, token ?? '');
    return room.game === null ? this.lobbyView(room, slot) : this.gameView(room, slot);
  }

  roomExists(code: string): boolean {
    return this.rooms.has(code);
  }

  private freshCode(): string {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const code = generateRoomCode((n) => (randomBytes(1)[0] / 256) * n);
      if (!this.rooms.has(code)) return code;
    }
    throw new HttpError(500, 'could not allocate a room code');
  }

  private getRoom(code: string): Room {
    const normalized = typeof code === 'string' ? code.trim().toUpperCase() : '';
    const room = this.rooms.get(normalized);
    if (!room) {
      throw new HttpError(404, 'room not found');
    }
    return room;
  }

  private addSlot(room: Room, name: string): PlayerSlot {
    const slot: PlayerSlot = {
      lobbyId: `p${room.nextSlotNumber}`,
      enginePlayerId: null,
      name,
      token: randomToken(),
    };
    room.nextSlotNumber += 1;
    room.slots.push(slot);
    return slot;
  }

  /** Accepts either the lobby id or the engine id as the player id. */
  private findSlot(room: Room, presentedId: string): PlayerSlot | undefined {
    return room.slots.find(
      (s) => s.lobbyId === presentedId || s.enginePlayerId === presentedId,
    );
  }

  private authenticate(room: Room, playerId: string, token: string): PlayerSlot {
    if (!playerId || typeof playerId !== 'string') {
      throw new HttpError(401, 'playerId is required');
    }
    const slot = this.findSlot(room, playerId);
    if (!slot || !token || slot.token !== token) {
      throw new HttpError(401, 'invalid player credentials');
    }
    return slot;
  }

  /** Engine id -> lobby id (falls back to the engine id if unmapped). */
  private toLobbyId(room: Room, engineId: string): string {
    const slot = room.slots.find((s) => s.enginePlayerId === engineId);
    return slot ? slot.lobbyId : engineId;
  }

  private remapRecord(
    room: Room,
    record: Record<string, number> | null | undefined,
  ): Record<string, number> | null {
    if (record === null || record === undefined) return null;
    const out: Record<string, number> = {};
    for (const [engineId, value] of Object.entries(record)) {
      out[this.toLobbyId(room, engineId)] = value;
    }
    return out;
  }

  private remapRound(room: Room, round: RoundResult | null): RoundResult | null {
    if (round === null) return null;
    return {
      ...round,
      submissions: this.remapRecord(room, round.submissions) ?? {},
      coWinners: (round.coWinners ?? []).map((id) => this.toLobbyId(room, id)),
      pointsAwarded: this.remapRecord(room, round.pointsAwarded) ?? {},
      deductions: this.remapRecord(room, round.deductions) ?? {},
    };
  }

  /**
   * Builds the engine's per-player view for the viewer (or the public
   * viewer when null) and translates every engine id in it back to the
   * lobby id the client was issued at join time.
   */
  private gameView(room: Room, viewer: PlayerSlot | null): PlayerView {
    const game = room.game as GameState;
    const view = buildPlayerView(game, viewer ? engineIdOf(viewer) : null, room.code);
    return {
      ...view,
      players: view.players.map((p) => ({ ...p, id: this.toLobbyId(room, p.id) })),
      you: view.you
        ? { ...view.you, playerId: this.toLobbyId(room, view.you.playerId) }
        : null,
      previousSubmissions: this.remapRecord(room, view.previousSubmissions),
      lastRound: this.remapRound(room, view.lastRound),
      standings: view.standings
        ? view.standings.map((s) => ({
            ...s,
            playerId: this.toLobbyId(room, s.playerId),
          }))
        : null,
      winners: (view.winners ?? []).map((id) => this.toLobbyId(room, id)),
    };
  }

  private lobbyView(room: Room, viewer: PlayerSlot | null): PlayerView {
    const { config } = room;
    return {
      roomCode: room.code,
      phase: 'lobby',
      config: {
        playerCount: config.playerCount,
        castleValues: [...config.castleValues],
        soldiersPerPlayer: config.soldiersPerPlayer,
      },
      castleIndex: 0,
      currentCastleValue: config.castleValues[0] ?? null,
      players: room.slots.map((s) => ({
        id: s.lobbyId,
        name: s.name,
        soldiers: config.soldiersPerPlayer,
        score: 0,
        submitted: false,
        isYou: viewer !== null && s === viewer,
      })),
      you: viewer
        ? {
            playerId: viewer.lobbyId,
            soldiers: config.soldiersPerPlayer,
            score: 0,
          }
        : null,
      submittedCount: 0,
      activeCount: room.slots.filter((s) => config.soldiersPerPlayer > 0).length,
      previousSubmissions: null,
      lastRound: null,
      standings: null,
      winners: [],
    };
  }
}
