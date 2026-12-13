import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  allActiveSubmitted,
  applySubmission,
  buildPlayerView,
  canSubmit,
  createGame,
  resolveRound,
  validateConfig,
} from './blotto';
import type { GameConfig, GameState } from '../shared/types';

function makeGame(
  overrides: Partial<GameConfig> = {},
  names: string[] = ['An', 'Binh'],
): GameState {
  return createGame(
    { playerCount: 2, castleValues: [10, 5], soldiersPerPlayer: 50, ...overrides },
    names,
  );
}

/** Submits every move in order, then resolves the round. */
function playRound(
  state: GameState,
  moves: Record<string, number>,
): GameState {
  let next = state;
  for (const [playerId, troops] of Object.entries(moves)) {
    next = applySubmission(next, playerId, troops);
  }
  assert.equal(allActiveSubmitted(next), true);
  return resolveRound(next);
}

test('validateConfig accepts a normal config and rejects bad ones', () => {
  assert.deepEqual(
    validateConfig({ playerCount: 3, castleValues: [10, 5], soldiersPerPlayer: 20 }),
    [],
  );
  assert.ok(
    validateConfig({ playerCount: 1, castleValues: [10], soldiersPerPlayer: 20 }).length > 0,
  );
  assert.ok(
    validateConfig({ playerCount: 2, castleValues: [], soldiersPerPlayer: 20 }).length > 0,
  );
  assert.ok(
    validateConfig({ playerCount: 2, castleValues: [0], soldiersPerPlayer: 20 }).length > 0,
  );
  assert.ok(
    validateConfig({ playerCount: 2, castleValues: [10], soldiersPerPlayer: 0 }).length > 0,
  );
  assert.ok(
    validateConfig({ playerCount: 2.5, castleValues: [10], soldiersPerPlayer: 20 }).length > 0,
  );
});

test('createGame initializes players, castle index and clears memory', () => {
  const game = makeGame({ playerCount: 3 }, ['An', 'Binh', 'Cuong']);
  assert.equal(game.phase, 'playing');
  assert.equal(game.castleIndex, 0);
  assert.equal(game.previousSubmissions, null);
  assert.equal(game.lastRound, null);
  assert.deepEqual(
    game.players.map((p) => [p.soldiers, p.score]),
    [
      [50, 0],
      [50, 0],
      [50, 0],
    ],
  );
  assert.throws(() => makeGame({ playerCount: 3 }, ['An', 'Binh']));
});

test('canSubmit enforces integer, minimum 1 and own soldier limit', () => {
  const game = makeGame();
  assert.equal(canSubmit(game, 'p1', 0).ok, false);
  assert.equal(canSubmit(game, 'p1', 51).ok, false);
  assert.equal(canSubmit(game, 'p1', 1.5).ok, false);
  assert.equal(canSubmit(game, 'p1', 50).ok, true);
  assert.equal(canSubmit(game, 'nobody', 5).ok, false);
  assert.throws(() => applySubmission(game, 'p1', 0));
});

test('sole winner takes full points and keeps all troops; loser spends theirs', () => {
  const before = makeGame();
  const after = playRound(before, { p1: 20, p2: 10 });

  assert.equal(after.castleIndex, 1);
  assert.equal(after.lastRound?.maxTroops, 20);
  assert.deepEqual(after.lastRound?.coWinners, ['p1']);
  assert.equal(after.lastRound?.pointsAwarded.p1, 10);
  assert.equal(after.players[0].score, 10);
  assert.equal(after.players[0].soldiers, 50, 'sole winner keeps troops');
  assert.equal(after.players[1].score, 0);
  assert.equal(after.players[1].soldiers, 40, 'loser loses submitted troops');
  assert.deepEqual(after.previousSubmissions, { p1: 20, p2: 10 });
});

test('engine functions never mutate their input state', () => {
  const before = makeGame();
  const submitted = applySubmission(before, 'p1', 5);
  assert.deepEqual(before.submissions, {});
  assert.equal(submitted.submissions.p1, 5);
  const after = playRound(submitted, { p2: 3 });
  assert.equal(before.castleIndex, 0);
  assert.equal(before.players[0].soldiers, 50);
  assert.equal(after.castleIndex, 1);
});

test('re-submitting before the round locks overwrites the previous choice', () => {
  let game = applySubmission(makeGame(), 'p1', 5);
  game = applySubmission(game, 'p1', 7);
  assert.equal(game.submissions.p1, 7);
  assert.equal(allActiveSubmitted(game), false);
});

test('tie at the top splits floor(a/c) points and both sides lose their troops', () => {
  const after = playRound(makeGame({ castleValues: [7, 1] }), { p1: 5, p2: 5 });
  assert.deepEqual(after.lastRound?.coWinners, ['p1', 'p2']);
  assert.equal(after.lastRound?.pointsAwarded.p1, 3, 'floor(7/2)');
  assert.equal(after.players[0].soldiers, 45);
  assert.equal(after.players[1].soldiers, 45);
});

test('tie at the top awards floor(a/c) to each co-leader only', () => {
  const before = makeGame({ playerCount: 3, castleValues: [10, 1] }, ['A', 'B', 'C']);
  const after = playRound(before, { p1: 9, p2: 9, p3: 4 });
  // Two co-leaders at M=9: floor(10/2)=5 each, both lose their 9 troops.
  assert.equal(after.lastRound?.pointsAwarded.p1, 5);
  assert.equal(after.lastRound?.pointsAwarded.p2, 5);
  assert.equal(after.lastRound?.pointsAwarded.p3, 0);
  assert.equal(after.players[0].soldiers, 41);
  assert.equal(after.players[2].soldiers, 46);
});

test('three-way tie at the top awards floor(a/3) to each co-leader', () => {
  const before = makeGame({ playerCount: 3, castleValues: [10, 1] }, ['A', 'B', 'C']);
  const after = playRound(before, { p1: 9, p2: 9, p3: 9 });
  assert.deepEqual(after.lastRound?.coWinners, ['p1', 'p2', 'p3']);
  assert.equal(after.lastRound?.pointsAwarded.p1, 3, 'floor(10/3)');
  assert.equal(after.lastRound?.pointsAwarded.p3, 3);
  assert.equal(after.players[2].soldiers, 41);
});

test('a broke player sits out later rounds while the game continues', () => {
  // 3 players, 10 soldiers each, 4 castles.
  // R1: p1/p2 tie at 9 -> 5 pts each, lose 9 (1 left); p3 sends 1 (9 left).
  let game = makeGame(
    { playerCount: 3, castleValues: [10, 10, 10, 10], soldiersPerPlayer: 10 },
    ['A', 'B', 'C'],
  );
  game = playRound(game, { p1: 9, p2: 9, p3: 1 });
  assert.equal(game.players[0].soldiers, 1);
  assert.equal(game.players[2].soldiers, 9);
  // R2: p1/p2 tie at 1 -> 5 pts each, both broke (0 left); p3 sole-wins? No:
  // p3 sends 2 > 1, so p3 sole-wins castle 2 and KEEPS 9 soldiers.
  game = playRound(game, { p1: 1, p2: 1, p3: 2 });
  assert.equal(game.players[0].soldiers, 0);
  assert.equal(game.players[1].soldiers, 0);
  assert.equal(game.players[2].soldiers, 9);
  assert.equal(game.phase, 'playing', 'one player still fighting');
  assert.equal(canSubmit(game, 'p1', 1).ok, false, 'broke player cannot submit');

  // R3: only p3 is active; their submission alone locks and resolves the round.
  assert.equal(allActiveSubmitted(game), false);
  game = applySubmission(game, 'p3', 4);
  assert.equal(allActiveSubmitted(game), true, 'broke players are not required');
  game = resolveRound(game);
  assert.deepEqual(game.lastRound?.submissions, { p3: 4 });
  assert.equal(game.players[2].score, 10 + 10, 'sole entrant wins castles 2 and 3');
  assert.equal(game.players[2].soldiers, 9, 'sole winner keeps troops');

  // R4: p3 wins the last castle uncontested; game ends.
  game = playRound(game, { p3: 1 });
  assert.equal(game.phase, 'ended');
  assert.equal(game.players[2].score, 30);
});

test('game ends early when every player is broke, with remaining castles unplayed', () => {
  const game = playRound(
    makeGame({ castleValues: [10, 10, 10], soldiersPerPlayer: 5 }),
    { p1: 5, p2: 5 },
  );
  assert.equal(game.phase, 'ended');
  assert.equal(game.castleIndex, 1, 'stopped after castle #1');
});

test('buildPlayerView never leaks current submissions, only the previous round', () => {
  let game = playRound(makeGame({ castleValues: [10, 10, 10] }), { p1: 11, p2: 4 });
  game = applySubmission(game, 'p1', 33);

  const view = buildPlayerView(game, 'p2', 'TEST');
  assert.equal(view.phase, 'playing');
  assert.equal(view.currentCastleValue, 10);
  assert.deepEqual(view.previousSubmissions, { p1: 11, p2: 4 });
  assert.equal(view.players[0].submitted, true);
  assert.equal(view.submittedCount, 1);
  assert.ok(!JSON.stringify(view).includes('33'), 'current move must stay hidden');
  assert.equal(view.you?.playerId, 'p2');

  const roundOne = buildPlayerView(makeGame(), 'p1');
  assert.equal(roundOne.previousSubmissions, null);
  assert.equal(roundOne.lastRound, null);
});

test('ended view reports standings and all tied top scorers as winners', () => {
  const game = playRound(
    makeGame({ castleValues: [7], soldiersPerPlayer: 20 }),
    { p1: 5, p2: 5 },
  );
  const view = buildPlayerView(game, null);
  assert.equal(view.phase, 'ended');
  assert.equal(view.currentCastleValue, null);
  assert.equal(view.standings?.length, 2);
  assert.deepEqual([...view.winners].sort(), ['p1', 'p2']);
  assert.equal(canSubmit(game, 'p1', 1).ok, false);
});
