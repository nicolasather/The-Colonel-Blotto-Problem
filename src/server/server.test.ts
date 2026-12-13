import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createServer } from './server';

interface ApiResponse {
  status: number;
  body: any;
  raw: string;
}

let server: Server;
let baseUrl: string;

before(async () => {
  server = createServer();
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  server.closeIdleConnections?.();
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
});

async function api(
  method: string,
  path: string,
  payload?: Record<string, unknown>,
): Promise<ApiResponse> {
  const init: RequestInit = { method };
  if (payload !== undefined) {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(payload);
  }
  const res = await fetch(`${baseUrl}${path}`, init);
  const raw = await res.text();
  let body: any = null;
  try {
    body = JSON.parse(raw);
  } catch {
    body = null;
  }
  return { status: res.status, body, raw };
}

function createConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    hostName: 'An',
    playerCount: 2,
    castleValues: [10, 5],
    soldiersPerPlayer: 97,
    ...overrides,
  };
}

/** Creates a room, joins the second player and starts the game. */
async function startedRoom(overrides: Record<string, unknown> = {}) {
  const created = await api('POST', '/api/rooms', createConfig(overrides));
  assert.equal(created.status, 201, created.raw);
  const code = created.body.roomCode as string;
  const host = created.body;

  const joined = await api('POST', `/api/rooms/${code}/join`, { playerName: 'Binh' });
  assert.equal(joined.status, 200, joined.raw);

  const started = await api('POST', `/api/rooms/${code}/start`, {
    playerId: host.playerId,
    token: host.token,
  });
  assert.equal(started.status, 200, started.raw);

  return { code, host, guest: joined.body };
}

test('health endpoint responds ok', async () => {
  const res = await api('GET', '/api/health');
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
});

test('room flow: create, join, start, then visibility rules hold', async () => {
  const { code, host, guest } = await startedRoom();

  assert.match(code, /^[ABCDEFGHJKLMNPQRSTUVWXYZ]{6}$/);
  assert.equal(typeof host.token, 'string');
  assert.equal(typeof guest.token, 'string');
  assert.notEqual(host.playerId, guest.playerId);

  // Round 1: previousSubmissions must be null (nothing to remember yet).
  const hostView = await api(
    'GET',
    `/api/rooms/${code}/state?playerId=${host.playerId}&token=${host.token}`,
  );
  assert.equal(hostView.status, 200, hostView.raw);
  assert.equal(hostView.body.state.phase, 'playing');
  assert.equal(hostView.body.state.previousSubmissions, null);
  assert.equal(hostView.body.state.lastRound, null);

  // Host submits 42 troops (distinctive number, easy to grep for).
  const submitted = await api('POST', `/api/rooms/${code}/submit`, {
    playerId: host.playerId,
    token: host.token,
    troops: 42,
  });
  assert.equal(submitted.status, 200, submitted.raw);

  // The guest's view must NOT leak the host's current-round 42.
  const guestView = await api(
    'GET',
    `/api/rooms/${code}/state?playerId=${guest.playerId}&token=${guest.token}`,
  );
  assert.equal(guestView.status, 200, guestView.raw);
  assert.ok(
    !guestView.raw.includes('42'),
    `guest view leaked host submission: ${guestView.raw}`,
  );
  assert.equal(guestView.body.state.previousSubmissions, null);
  const hostInGuestView = guestView.body.state.players.find(
    (p: any) => p.name === 'An',
  );
  assert.equal(hostInGuestView.submitted, true);

  // Invalid submissions are rejected (0 and more than the player has).
  const tooFew = await api('POST', `/api/rooms/${code}/submit`, {
    playerId: guest.playerId,
    token: guest.token,
    troops: 0,
  });
  assert.equal(tooFew.status, 400);
  assert.match(tooFew.body.error, /troop|least|greater|integer/i);

  const tooMany = await api('POST', `/api/rooms/${code}/submit`, {
    playerId: guest.playerId,
    token: guest.token,
    troops: 999,
  });
  assert.equal(tooMany.status, 400);

  // Guest submits 10 -> round resolves immediately.
  const guestSubmit = await api('POST', `/api/rooms/${code}/submit`, {
    playerId: guest.playerId,
    token: guest.token,
    troops: 10,
  });
  assert.equal(guestSubmit.status, 200, guestSubmit.raw);

  // Host was sole max (42 > 10): gains castle 1's 10 points and KEEPS troops.
  const afterRound = guestSubmit.body.state;
  assert.equal(afterRound.castleIndex, 1);
  assert.equal(afterRound.lastRound.castleValue, 10);
  assert.equal(afterRound.lastRound.maxTroops, 42);
  assert.deepEqual(afterRound.lastRound.pointsAwarded[host.playerId], 10);
  // Previous submissions are now visible (round 1 was "last round").
  assert.equal(afterRound.previousSubmissions[host.playerId], 42);
  assert.equal(afterRound.previousSubmissions[guest.playerId], 10);

  const hostAfter = afterRound.players.find((p: any) => p.id === host.playerId);
  const guestAfter = afterRound.players.find((p: any) => p.id === guest.playerId);
  assert.equal(hostAfter.score, 10);
  assert.equal(hostAfter.soldiers, 97, 'sole winner keeps all troops');
  assert.equal(guestAfter.score, 0);
  assert.equal(guestAfter.soldiers, 87, 'loser loses submitted troops');
});

test('full game ends and reports standings and winners', async () => {
  const { code, host, guest } = await startedRoom({
    castleValues: [7],
    soldiersPerPlayer: 20,
  });

  // Tie at 5 each on a 7-point castle -> floor(7/2)=3 each, remainder vanishes,
  // and both tied players lose their 5 troops. Game ends (only castle).
  await api('POST', `/api/rooms/${code}/submit`, {
    playerId: host.playerId,
    token: host.token,
    troops: 5,
  });
  const finalSubmit = await api('POST', `/api/rooms/${code}/submit`, {
    playerId: guest.playerId,
    token: guest.token,
    troops: 5,
  });
  assert.equal(finalSubmit.status, 200, finalSubmit.raw);

  const state = finalSubmit.body.state;
  assert.equal(state.phase, 'ended');
  assert.equal(state.lastRound.pointsAwarded[host.playerId], 3);
  assert.equal(state.lastRound.pointsAwarded[guest.playerId], 3);

  const guestView = await api(
    'GET',
    `/api/rooms/${code}/state?playerId=${guest.playerId}&token=${guest.token}`,
  );
  assert.equal(guestView.body.state.phase, 'ended');
  assert.equal(guestView.body.state.standings.length, 2);
  assert.equal(guestView.body.state.winners.length, 2, 'tied scores -> both win');

  // No more submissions accepted after the game ended.
  const late = await api('POST', `/api/rooms/${code}/submit`, {
    playerId: host.playerId,
    token: host.token,
    troops: 1,
  });
  assert.equal(late.status, 409);
});

test('bad credentials and unknown rooms are rejected', async () => {
  const created = await api('POST', '/api/rooms', createConfig());
  assert.equal(created.status, 201, created.raw);
  const code = created.body.roomCode as string;

  const wrongToken = await api('GET', `/api/rooms/${code}/state?playerId=p1&token=nope`);
  assert.equal(wrongToken.status, 401);

  const missingRoom = await api('GET', '/api/rooms/ZZZZZZ/state');
  assert.equal(missingRoom.status, 404);

  const badConfig = await api('POST', '/api/rooms', {
    hostName: 'An',
    playerCount: 1,
    castleValues: [10],
    soldiersPerPlayer: 10,
  });
  assert.equal(badConfig.status, 400);
  assert.equal(typeof badConfig.body.error, 'string');
});

test('player names with HTML metacharacters are rejected (XSS defense-in-depth)', async () => {
  const evilHost = await api('POST', '/api/rooms', createConfig({ hostName: '<svg onload=alert(1)>' }));
  assert.equal(evilHost.status, 400);
  assert.match(evilHost.body.error, /must not contain/i);

  const created = await api('POST', '/api/rooms', createConfig());
  assert.equal(created.status, 201, created.raw);
  const code = created.body.roomCode as string;

  const evilJoin = await api('POST', `/api/rooms/${code}/join`, { playerName: '<b>x</b>' });
  assert.equal(evilJoin.status, 400);
  assert.match(evilJoin.body.error, /must not contain/i);

  const quoteJoin = await api('POST', `/api/rooms/${code}/join`, { playerName: 'A"B' });
  assert.equal(quoteJoin.status, 400);
});

test('re-submit before lock overwrites, public view leaks nothing, lobby flow guards hold', async () => {
  const { code, host, guest } = await startedRoom();

  // Host changes their mind before the round locks: last value wins.
  const first = await api('POST', `/api/rooms/${code}/submit`, {
    playerId: host.playerId,
    token: host.token,
    troops: 42,
  });
  assert.equal(first.status, 200, first.raw);
  const changed = await api('POST', `/api/rooms/${code}/submit`, {
    playerId: host.playerId,
    token: host.token,
    troops: 44,
  });
  assert.equal(changed.status, 200, changed.raw);

  // Public (credential-less) view: submitted flag visible, troops hidden.
  const pub = await api('GET', `/api/rooms/${code}/state`);
  assert.equal(pub.status, 200, pub.raw);
  assert.equal(pub.body.state.you, null);
  assert.ok(!pub.raw.includes('44'), `public view leaked submission: ${pub.raw}`);

  // Guest locks the round with 10 -> the overwritten 44 is what applied,
  // and previousSubmissions (keyed by lobby ids) reports 44, not 42.
  const resolved = await api('POST', `/api/rooms/${code}/submit`, {
    playerId: guest.playerId,
    token: guest.token,
    troops: 10,
  });
  assert.equal(resolved.status, 200, resolved.raw);
  assert.equal(resolved.body.state.lastRound.maxTroops, 44);
  assert.equal(resolved.body.state.previousSubmissions[host.playerId], 44);

  // Wrong-token submit is rejected with 401.
  const badSubmit = await api('POST', `/api/rooms/${code}/submit`, {
    playerId: guest.playerId,
    token: 'wrong',
    troops: 1,
  });
  assert.equal(badSubmit.status, 401);
});

test('lobby guards: host-only start, min 2 players, full room, join after start', async () => {
  const created = await api('POST', '/api/rooms', createConfig({ playerCount: 2 }));
  assert.equal(created.status, 201, created.raw);
  const code = created.body.roomCode as string;
  const host = created.body;

  // Cannot start alone.
  const solo = await api('POST', `/api/rooms/${code}/start`, {
    playerId: host.playerId,
    token: host.token,
  });
  assert.equal(solo.status, 400);

  const joined = await api('POST', `/api/rooms/${code}/join`, { playerName: 'Binh' });
  assert.equal(joined.status, 200, joined.raw);

  // Non-host cannot start.
  const nonHostStart = await api('POST', `/api/rooms/${code}/start`, {
    playerId: joined.body.playerId,
    token: joined.body.token,
  });
  assert.equal(nonHostStart.status, 403);

  // Room is full (2 slots).
  const third = await api('POST', `/api/rooms/${code}/join`, { playerName: 'Cuong' });
  assert.equal(third.status, 409);

  // Host starts; afterwards joining is closed.
  const started = await api('POST', `/api/rooms/${code}/start`, {
    playerId: host.playerId,
    token: host.token,
  });
  assert.equal(started.status, 200, started.raw);
  const lateJoin = await api('POST', `/api/rooms/${code}/join`, { playerName: 'Cuong' });
  assert.equal(lateJoin.status, 409);
});

test('static index is served at /', async () => {
  const res = await fetch(`${baseUrl}/`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /text\/html/);
});
