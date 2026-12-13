import { randomBytes } from 'node:crypto';
import type {
  GameConfig,
  GameState,
  PlayerView,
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
  /** Id handed out at join time; stable for the whole lobby phase. */
  lobbyId: string;
  /** Engine-assigned id once the game starts (may equal lobbyId). */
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

/** Letters only, excluding I and O so codes are unambiguous when read aloud. */
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const CODE_LENGTH = 4;
const MAX_NAME_LENGTH = 24;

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

function canonicalId(slot: PlayerSlot): string {
  return slot.enginePlayerId ?? slot.lobbyId;
}

/**
 * In-memory room registry and lobby/game orchestration.
 *
 * The lobby (player list, names, tokens) is owned here; the pure engine
 * (src/engine/blotto) owns round rules and per-player view filtering.
 * When the host starts a room, lobby slots are mapped (in join order)
 * onto engine players created from the same names. Clients may keep
 * using their lobby id afterwards — it is accepted as an alias for the
 * engine id via findSlot.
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
    const engineId = canonicalId(slot);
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

  private gameView(room: Room, viewer: PlayerSlot | null): PlayerView {
    const game = room.game as GameState;
    return buildPlayerView(game, viewer ? canonicalId(viewer) : null, room.code);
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
        id: canonicalId(s),
        name: s.name,
        soldiers: config.soldiersPerPlayer,
        score: 0,
        submitted: false,
        isYou: viewer !== null && s === viewer,
      })),
      you: viewer
        ? {
            playerId: canonicalId(viewer),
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
