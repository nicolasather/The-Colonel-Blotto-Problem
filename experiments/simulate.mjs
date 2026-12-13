// LIVE simulation against the real compiled server (dist/server/server.js).
// Plain Node 24 ESM, global fetch, NO deps.
// Spawns a fresh server child per scenario (avoids the 120 req/min/IP rate
// limit producing false failures) and kills only that child PID in finally.
// Independently reimplements the scoring rules to cross-check the server.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join as pathJoin } from 'node:path';

const ROOT = pathJoin(dirname(fileURLToPath(import.meta.url)), '..');
const SERVER_JS = pathJoin(ROOT, 'dist', 'server', 'server.js');
const BASE_PORT = 3461;

let failures = [];
let checksPassed = 0;
function fail(msg) { failures.push(msg); console.log(`  FAIL: ${msg}`); }
function pass(msg) { checksPassed++; console.log(`  ok: ${msg}`); }
function assert(cond, msg) { if (cond) pass(msg); else fail(msg); return !!cond; }

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// ---------- server lifecycle ----------
let portCounter = 0;
async function spawnServer() {
  const port = BASE_PORT + (portCounter++ % 40);
  const child = spawn(process.execPath, [SERVER_JS], {
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let errBuf = '';
  child.stderr.on('data', (d) => { errBuf += d; });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`${base}/api/health`);
      if (r.ok) return { child, base, getErr: () => errBuf };
    } catch { /* not up yet */ }
    if (child.exitCode !== null) break;
    await sleep(100);
  }
  try { child.kill(); } catch { /* noop */ }
  throw new Error(`server did not become healthy on port ${port}: ${errBuf}`);
}
async function killServer(child) {
  if (!child || child.exitCode !== null) return;
  try { child.kill(); } catch { /* noop */ }
  await Promise.race([new Promise((r) => child.once('exit', r)), sleep(3000)]);
  if (child.exitCode === null) { try { child.kill('SIGKILL'); } catch { /* noop */ } }
}

// ---------- HTTP helpers (return {status, json}) ----------
async function req(base, method, path, body) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const res = await fetch(base + path, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* keep null */ }
    if (res.status === 429 && attempt < 5) { await sleep(1200); continue; }
    return { status: res.status, json, text };
  }
}

async function createRoom(base, hostName, config) {
  const r = await req(base, 'POST', '/api/rooms', { hostName, ...config });
  if (!(r.status === 201 || r.status === 200)) throw new Error(`createRoom ${r.status}: ${r.text}`);
  const j = r.json;
  return { code: j.roomCode || j.state?.roomCode, host: { playerId: j.playerId, token: j.token, name: hostName }, raw: j };
}
async function join(base, code, name) {
  const r = await req(base, 'POST', `/api/rooms/${code}/join`, { playerName: name });
  if (r.status !== 200) throw new Error(`join ${r.status}: ${r.text}`);
  const j = r.json;
  return { playerId: j.playerId, token: j.token, name };
}
async function start(base, code, p) {
  const r = await req(base, 'POST', `/api/rooms/${code}/start`, { playerId: p.playerId, token: p.token });
  return r;
}
async function submit(base, code, p, troops) {
  return req(base, 'POST', `/api/rooms/${code}/submit`, { playerId: p.playerId, token: p.token, troops });
}
async function getState(base, code, p) {
  const q = p ? `?playerId=${encodeURIComponent(p.playerId)}&token=${encodeURIComponent(p.token)}` : '';
  const r = await req(base, 'GET', `/api/rooms/${code}/state${q}`);
  if (r.status !== 200) throw new Error(`getState ${r.status}: ${r.text}`);
  return { state: r.json.state, raw: r.json, text: r.text };
}

// ---------- deep search for a sentinel number ----------
function containsNumberDeep(node, target, path = '$') {
  if (typeof node === 'number') return node === target ? [path] : null;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      const hit = containsNumberDeep(node[i], target, `${path}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }
  if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      const hit = containsNumberDeep(v, target, `${path}.${k}`);
      if (hit) return hit;
    }
  }
  return null;
}
function mapsEqual(a, b) {
  if (a === null || a === undefined || b === null || b === undefined) return a == null && b == null;
  const ka = Object.keys(a).sort(); const kb = Object.keys(b).sort();
  if (ka.length !== kb.length) return false;
  return ka.every((k, i) => k === kb[i] && Number(a[k]) === Number(b[k]));
}

// ---------- independent expected-state tracker (from RULES, no engine import) ----------
// players: [{id,name,soldiers,score}] in lobby order; castles = config values.
function makeTracker(ids, castleValues, m) {
  return {
    ids: [...ids],
    castleValues: [...castleValues],
    soldiers: Object.fromEntries(ids.map((id) => [id, m])),
    score: Object.fromEntries(ids.map((id) => [id, 0])),
    castleIndex: 0,
    prevSubs: null, // last round's submissions map (lobby ids)
    lastRound: null,
  };
}
function trackerApply(t, subs) {
  // subs: {lobbyId: troops} for active (soldiers>0) players
  const j = t.castleIndex;
  const a = t.castleValues[j];
  const vals = Object.values(subs);
  const M = Math.max(...vals);
  const tied = Object.keys(subs).filter((id) => subs[id] === M);
  const c = tied.length;
  const pointsAwarded = {}; const deductions = {};
  for (const id of Object.keys(subs)) {
    const isTop = subs[id] === M;
    pointsAwarded[id] = isTop ? (c === 1 ? a : Math.floor(a / c)) : 0;
    deductions[id] = isTop && c === 1 ? 0 : subs[id];
  }
  for (const id of Object.keys(subs)) {
    t.soldiers[id] -= deductions[id];
    t.score[id] += pointsAwarded[id];
  }
  const round = { castleIndex: j, castleValue: a, submissions: { ...subs }, maxTroops: M, coWinners: [...tied], pointsAwarded, deductions };
  t.prevSubs = { ...subs };
  t.lastRound = round;
  t.castleIndex += 1;
  return round;
}
function trackerEnded(t) {
  return t.castleIndex >= t.castleValues.length || t.ids.every((id) => t.soldiers[id] <= 0);
}

// cross-check a server PlayerView against tracker (after a resolution / round advance)
function checkViewVsTracker(view, t, label) {
  let ok = true;
  const byId = Object.fromEntries(view.players.map((p) => [p.id, p]));
  for (const id of t.ids) {
    const vp = byId[id];
    if (!vp) { fail(`${label}: player ${id} missing from view`); ok = false; continue; }
    if (vp.soldiers !== t.soldiers[id]) { fail(`${label}: ${id} soldiers server=${vp.soldiers} tracker=${t.soldiers[id]}`); ok = false; }
    if (vp.score !== t.score[id]) { fail(`${label}: ${id} score server=${vp.score} tracker=${t.score[id]}`); ok = false; }
  }
  if (!mapsEqual(view.previousSubmissions, t.prevSubs)) {
    fail(`${label}: previousSubmissions server=${JSON.stringify(view.previousSubmissions)} tracker=${JSON.stringify(t.prevSubs)}`); ok = false;
  }
  if (t.lastRound) {
    const lr = view.lastRound;
    if (!lr) { fail(`${label}: lastRound missing`); ok = false; }
    else {
      if (!mapsEqual(lr.submissions, t.lastRound.submissions)) { fail(`${label}: lastRound.submissions ${JSON.stringify(lr.submissions)} != ${JSON.stringify(t.lastRound.submissions)}`); ok = false; }
      if (lr.maxTroops !== t.lastRound.maxTroops) { fail(`${label}: lastRound.maxTroops ${lr.maxTroops} != ${t.lastRound.maxTroops}`); ok = false; }
      if (lr.castleValue !== t.lastRound.castleValue) { fail(`${label}: lastRound.castleValue mismatch`); ok = false; }
      if (!mapsEqual(lr.pointsAwarded, t.lastRound.pointsAwarded)) { fail(`${label}: lastRound.pointsAwarded ${JSON.stringify(lr.pointsAwarded)} != ${JSON.stringify(t.lastRound.pointsAwarded)}`); ok = false; }
      if (!mapsEqual(lr.deductions, t.lastRound.deductions)) { fail(`${label}: lastRound.deductions mismatch`); ok = false; }
      const cw = [...(lr.coWinners || [])].sort().join(',');
      const tcw = [...t.lastRound.coWinners].sort().join(',');
      if (cw !== tcw) { fail(`${label}: lastRound.coWinners ${cw} != ${tcw}`); ok = false; }
    }
  }
  if (ok) pass(`${label}: soldiers/scores/previousSubmissions/lastRound match independent tracker`);
  return ok;
}

function standingsCheck(view, t, label) {
  const st = view.standings;
  if (!st) { fail(`${label}: standings null at end`); return; }
  let ok = true;
  for (let i = 1; i < st.length; i++) {
    if (st[i - 1].score < st[i].score) { fail(`${label}: standings not sorted desc at ${i}`); ok = false; }
  }
  const top = st[0].score;
  const expectedWinners = t.ids.filter((id) => t.score[id] === top).sort().join(',');
  const gotWinners = [...(view.winners || [])].sort().join(',');
  if (gotWinners !== expectedWinners) { fail(`${label}: winners ${gotWinners} != tracker top ${expectedWinners}`); ok = false; }
  for (const s of st) {
    if (s.score !== t.score[s.playerId]) { fail(`${label}: standings score ${s.playerId} ${s.score} != tracker ${t.score[s.playerId]}`); ok = false; }
    if (s.soldiers !== t.soldiers[s.playerId]) { fail(`${label}: standings soldiers ${s.playerId} mismatch`); ok = false; }
  }
  if (ok) pass(`${label}: standings sorted desc, winners = all at top score (${top})`);
}

// ---------- seeded LCG ----------
function makeLcg(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s; };
}
function strategyPick(kind, ctx) {
  // ctx: {soldiers, remainingSoldiersSame, castleValue, remainingCastles, prevMax, rng}
  const s = ctx.soldiers;
  switch (kind) {
    case 0: return ctx.castleValue >= 15 ? s : 1;                       // all-in big castles
    case 1: return Math.min(s, Math.max(1, Math.ceil(s / Math.max(1, ctx.remainingCastles)))); // steady
    case 2: return ctx.prevMax === null ? 1 : Math.min(s, ctx.prevMax + 1); // copy-last-max+1
    case 3: return 1 + (ctx.rng() % s);                                 // seeded random
    default: return 1;                                                  // minimal
  }
}

async function buildRoom(base, k, names, config) {
  const created = await createRoom(base, names[0], config);
  const code = created.code;
  const players = [created.host];
  // host playerId from create response
  players[0] = { playerId: created.host.playerId, token: created.host.token, name: names[0] };
  for (let i = 1; i < k; i++) players.push(await join(base, code, names[i]));
  const sr = await start(base, code, players[0]);
  if (sr.status !== 200) throw new Error(`start ${sr.status}: ${sr.text}`);
  return { code, players, startView: sr.json.state };
}

// ================= Scenario A: mixed strategies full game =================
async function scenarioA(base, k) {
  const label = `k=${k} A(mixed)`;
  console.log(`\n=== ${label} ===`);
  const castles = [10, 5, 15, 5, 10, 20];
  const m = 30;
  const names = Array.from({ length: k }, (_, i) => `P${i + 1}`);
  const { code, players, startView } = await buildRoom(base, k, names, {
    playerCount: k, castleValues: castles, soldiersPerPlayer: m,
  });
  const ids = players.map((p) => p.playerId);
  const t = makeTracker(ids, castles, m);
  assert(startView.phase === 'playing' && startView.castleIndex === 0, `${label}: starts playing at castle 0`);
  assert(startView.previousSubmissions === null, `${label}: round1 previousSubmissions null`);

  const rngs = players.map((_, i) => makeLcg(12345 + k * 1000 + i * 777));
  const stratOf = (i) => i % 5;
  let prevSubsMap = null;
  let rounds = 0;
  let leakOk = true;

  for (let iter = 0; iter < 50; iter++) {
    const view0 = (await getState(base, code, players[0])).state;
    if (view0.phase === 'ended') break;
    const castleIdx = view0.castleIndex;
    const castleValue = castles[castleIdx];
    const remainingCastles = castles.length - castleIdx;
    // expected previous submissions visibility this round
    if (castleIdx === 0) {
      if (!assert(view0.previousSubmissions === null, `${label} r1: previousSubmissions null`)) leakOk = false;
    } else if (prevSubsMap) {
      if (!assert(mapsEqual(view0.previousSubmissions, prevSubsMap), `${label} r${castleIdx + 1}: previousSubmissions == prior round map`)) leakOk = false;
    }
    const prevMax = prevSubsMap ? Math.max(...Object.values(prevSubsMap)) : null;

    // decide submissions for active players (tracker soldiers>0)
    const subs = {};
    players.forEach((p, i) => {
      const sold = t.soldiers[p.playerId];
      if (sold > 0) subs[p.playerId] = strategyPick(stratOf(i), { soldiers: sold, castleValue, remainingCastles, prevMax, rng: rngs[i] });
    });
    // LEAK PROBE in round 1: first player submits sentinel 41? m=30 too small.
    // Use a dedicated sentinel only if legal here; scenario A uses legal subs,
    // so the probe is: after first submit, others must not see that number
    // unless it coincides with public fields. We probe with the first
    // submitter's value and verify no OTHER player's current value appears
    // in others' views via previousSubmissions/lastRound (checked below),
    // plus a true sentinel probe in the dedicated scenario.
    const order = Object.keys(subs);
    let probedValue = null;
    for (let oi = 0; oi < order.length; oi++) {
      const pid = order[oi];
      const p = players.find((x) => x.playerId === pid);
      const r = await submit(base, code, p, subs[pid]);
      if (r.status !== 200) { fail(`${label} r${castleIdx + 1}: submit ${pid}=${subs[pid]} -> ${r.status} ${r.text}`); }
      if (oi === 0 && order.length > 1) {
        probedValue = subs[pid];
        // fetch every other player's view; current-round value must not leak
        // through previousSubmissions (must still equal prior round) — and
        // lastRound must still be the prior round.
        for (const other of players) {
          if (other.playerId === pid) continue;
          const ov = (await getState(base, code, other)).state;
          if (!mapsEqual(ov.previousSubmissions, prevSubsMap)) { leakOk = false; fail(`${label} leakprobe r${castleIdx + 1}: ${other.playerId} previousSubmissions changed mid-round: ${JSON.stringify(ov.previousSubmissions)}`); }
          const expectLastIdx = castleIdx - 1;
          if (castleIdx === 0) {
            if (ov.lastRound !== null) { leakOk = false; fail(`${label} leakprobe r1: ${other.playerId} sees lastRound mid-round`); }
          } else if (!ov.lastRound || ov.lastRound.castleIndex !== expectLastIdx) {
            leakOk = false; fail(`${label} leakprobe r${castleIdx + 1}: ${other.playerId} lastRound advanced mid-round`);
          }
          // submitted flag for the first submitter should be true (allowed), value hidden:
          const fp = ov.players.find((x) => x.id === pid);
          if (!fp || fp.submitted !== true) { leakOk = false; fail(`${label} leakprobe: submitted flag for ${pid} not visible to ${other.playerId}`); }
        }
        if (leakOk) console.log(`  leak-probe r${castleIdx + 1}: first submit (${pid}=${probedValue}) hidden from ${order.length - 1} others (prevSubs/lastRound unchanged, only submitted flag set)`);
      }
    }
    rounds++;
    trackerApply(t, subs);
    prevSubsMap = { ...subs };

    const viewAfter = (await getState(base, code, players[0])).state;
    const expectedIdx = trackerEnded(t) ? viewAfter.castleIndex : t.castleIndex;
    if (viewAfter.phase === 'playing' && viewAfter.castleIndex !== t.castleIndex) {
      fail(`${label} r${castleIdx + 1}: castleIndex server=${viewAfter.castleIndex} tracker=${t.castleIndex}`);
    }
    checkViewVsTracker(viewAfter, t, `${label} after r${castleIdx + 1}`);
    if (viewAfter.phase === 'ended') break;
    if (iter === 49) fail(`${label}: exceeded 50 iterations without ending`);
  }

  const finalView = (await getState(base, code, players[0])).state;
  assert(finalView.phase === 'ended', `${label}: phase=ended at end`);
  standingsCheck(finalView, t, label);
  const byName = Object.fromEntries(finalView.players.map((p) => [p.name, p]));
  const compact = finalView.standings.map((s) => `${s.name}:${s.score}pts/${s.soldiers}sol`).join(' ');
  const winnerNames = finalView.standings.filter((s) => finalView.winners.includes(s.playerId)).map((s) => s.name).join(',');
  console.log(`  FINAL [${label}] rounds=${rounds} standings: ${compact} | winners=${winnerNames}`);
  return { label, rounds, finalStandings: compact, winners: winnerNames, leakOk, view: finalView, tracker: t };
}

// ================= Dedicated sentinel leak probe (m=97, sentinel=41) =================
async function scenarioLeak(base, k) {
  const label = `k=${k} LEAK(m=97,sentinel=41)`;
  console.log(`\n=== ${label} ===`);
  // castles [3,5] : values/subset sums {3,5,8} never 41; m=97, k<=5 -> counts 1..5, scores small.
  // soldiers fields can be 97-41=56 etc; ensure 41 never equals a public field pre-probe:
  // before any submit soldiers=97, scores=0, castleIndex=0, values 3/5 subset sums avoid 41.
  const castles = [3, 5];
  const m = 97; const SENTINEL = 41;
  const names = Array.from({ length: k }, (_, i) => `L${i + 1}`);
  const { code, players } = await buildRoom(base, k, names, {
    playerCount: k, castleValues: castles, soldiersPerPlayer: m,
  });
  const ids = players.map((p) => p.playerId);
  const t = makeTracker(ids, castles, m);
  let leakOk = true;
  // Round 1: player0 submits SENTINEL first; check every other player's raw view.
  const r1 = await submit(base, code, players[0], SENTINEL);
  assert(r1.status === 200, `${label}: sentinel submit accepted`);
  for (let i = 1; i < k; i++) {
    const { state, raw } = await getState(base, code, players[i]);
    const hit = containsNumberDeep(raw, SENTINEL);
    if (hit) { leakOk = false; fail(`${label}: SENTINEL ${SENTINEL} LEAKED to ${players[i].playerId} at ${hit.join('.')}`); }
    else pass(`${label}: sentinel absent from ${players[i].playerId} view (deep search)`);
    if (state.previousSubmissions !== null) { leakOk = false; fail(`${label}: ${players[i].playerId} previousSubmissions not null in round 1`); }
    if (state.lastRound !== null) { leakOk = false; fail(`${label}: ${players[i].playerId} lastRound not null mid-round-1`); }
  }
  // own view may legitimately not contain own current submission either (PlayerView has no own-current field) — informational only.
  // Finish round 1: everyone else submits 1..small distinct values < 41 (all lose; player0 sole max keeps 41)
  const subs1 = { [ids[0]]: SENTINEL };
  for (let i = 1; i < k; i++) subs1[ids[i]] = i; // 1..4
  for (let i = 1; i < k; i++) {
    const r = await submit(base, code, players[i], subs1[ids[i]]);
    if (r.status !== 200) fail(`${label}: finish r1 submit p${i + 1} -> ${r.status} ${r.text}`);
  }
  trackerApply(t, subs1);
  const v1 = (await getState(base, code, players[1])).state; // player2's view of resolved round
  if (!v1.lastRound || v1.lastRound.submissions[ids[0]] !== SENTINEL) {
    fail(`${label}: after resolution lastRound.submissions missing sentinel: ${JSON.stringify(v1.lastRound?.submissions)}`);
  } else pass(`${label}: after resolution sentinel visible in lastRound.submissions for others`);
  if (!mapsEqual(v1.previousSubmissions, subs1)) fail(`${label}: round2 previousSubmissions != round1 map`);
  else pass(`${label}: round2 previousSubmissions == round1 map (incl. sentinel)`);
  checkViewVsTracker(v1, t, `${label} after r1`);
  // sole winner keeps troops
  assert(t.soldiers[ids[0]] === m, `${label} tracker: sole max keeps ${SENTINEL} (soldiers=${t.soldiers[ids[0]]})`);
  return { label, leakOk };
}

// ================= Scenario B: tie split =================
async function scenarioB(base, k) {
  const label = `k=${k} B(tie-split)`;
  console.log(`\n=== ${label} ===`);
  const castles = [7, 10]; const m = 50;
  const names = Array.from({ length: k }, (_, i) => `T${i + 1}`);
  const { code, players } = await buildRoom(base, k, names, {
    playerCount: k, castleValues: castles, soldiersPerPlayer: m,
  });
  const ids = players.map((p) => p.playerId);
  const t = makeTracker(ids, castles, m);
  // Round 1: exactly two submit 20 (max), rest submit 5.
  const subs1 = {};
  ids.forEach((id, i) => { subs1[id] = i < 2 ? 20 : 5; });
  for (const p of players) {
    const r = await submit(base, code, p, subs1[p.playerId]);
    if (r.status !== 200) fail(`${label}: r1 submit ${p.playerId} -> ${r.status} ${r.text}`);
  }
  const expRound = trackerApply(t, subs1);
  const v = (await getState(base, code, players[0])).state;
  checkViewVsTracker(v, t, `${label} after r1`);
  assert(expRound.coWinners.length === 2, `${label}: tracker tied pair size 2`);
  assert(v.lastRound && v.lastRound.coWinners.length === 2, `${label}: server coWinners size 2`);
  assert(Math.floor(7 / 2) === 3, `${label}: floor(7/2)=3 sanity`);
  ids.forEach((id, i) => {
    const vp = v.players.find((x) => x.id === id);
    if (i < 2) {
      assert(vp.score === 3 && vp.soldiers === 30, `${label}: tied ${id} score=3 soldiers=30 (got ${vp.score}/${vp.soldiers})`);
    } else {
      assert(vp.score === 0 && vp.soldiers === 45, `${label}: loser ${id} score=0 soldiers=45 (got ${vp.score}/${vp.soldiers})`);
    }
  });
  // Round 2: single unique max (player index1 submits 25; others 1) wins 10 and KEEPS troops.
  // Need soldiers: idx1 has 30; submit 25 < 30 ok. Others: idx0 has 30 submit 1; rest 45 submit 1.
  if (v.phase === 'playing') {
    const subs2 = {}; ids.forEach((id, i) => { subs2[id] = i === 1 ? 25 : 1; });
    for (const p of players) {
      const r = await submit(base, code, p, subs2[p.playerId]);
      if (r.status !== 200) fail(`${label}: r2 submit ${p.playerId} -> ${r.status} ${r.text}`);
    }
    const soldBefore = t.soldiers[ids[1]];
    trackerApply(t, subs2);
    const v2 = (await getState(base, code, players[0])).state;
    checkViewVsTracker(v2, t, `${label} after r2`);
    const w = v2.players.find((x) => x.id === ids[1]);
    assert(w.soldiers === soldBefore, `${label}: sole winner KEEPS troops (soldiers ${soldBefore} before/after, got ${w.soldiers})`);
    assert(w.score === t.score[ids[1]], `${label}: sole winner score ${w.score} == tracker ${t.score[ids[1]]}`);
    assert(v2.phase === 'ended', `${label}: ended after all castles resolved`);
    standingsCheck(v2, t, label);
    console.log(`  FINAL [${label}] standings: ${v2.standings.map((s) => `${s.name}:${s.score}pts/${s.soldiers}sol`).join(' ')}`);
  } else {
    fail(`${label}: game ended unexpectedly after round 1`);
  }
}

// ================= Scenario C: all-in bust =================
async function scenarioC(base, k) {
  const label = `k=${k} C(all-in-bust)`;
  console.log(`\n=== ${label} ===`);
  const castles = [5, 5, 5]; const m = 20;
  const names = Array.from({ length: k }, (_, i) => `B${i + 1}`);
  const { code, players } = await buildRoom(base, k, names, {
    playerCount: k, castleValues: castles, soldiersPerPlayer: m,
  });
  const ids = players.map((p) => p.playerId);
  const t = makeTracker(ids, castles, m);
  const subs = Object.fromEntries(ids.map((id) => [id, 20]));
  for (const p of players) {
    const r = await submit(base, code, p, 20);
    if (r.status !== 200) fail(`${label}: submit ${p.playerId} -> ${r.status} ${r.text}`);
  }
  trackerApply(t, subs);
  const v = (await getState(base, code, players[0])).state;
  checkViewVsTracker(v, t, `${label} after r1`);
  assert(v.phase === 'ended', `${label}: phase=ended immediately after all-in tie`);
  const expectPts = Math.floor(5 / k);
  const okPts = v.players.every((p) => p.score === expectPts && p.soldiers === 0);
  assert(okPts, `${label}: every player score=floor(5/${k})=${expectPts} soldiers=0 (got ${v.players.map((p) => `${p.id}:${p.score}/${p.soldiers}`).join(' ')})`);
  standingsCheck(v, t, label);
  // no further submits accepted -> expect 409
  const late = await submit(base, code, players[0], 1);
  assert(late.status === 409, `${label}: post-end submit rejected 409 (got ${late.status}: ${late.text.slice(0, 120)})`);
  console.log(`  FINAL [${label}] standings: ${(v.standings || []).map((s) => `${s.name}:${s.score}pts/${s.soldiers}sol`).join(' ')}`);
}

// ================= Scenario D: legality probes (k=2 room) =================
async function scenarioD(base) {
  const label = `k=2 D(legality)`;
  console.log(`\n=== ${label} ===`);
  const created = await createRoom(base, 'Host', { playerCount: 2, castleValues: [10, 10], soldiersPerPlayer: 20 });
  const code = created.code;
  const host = { playerId: created.host.playerId, token: created.host.token, name: 'Host' };
  const guest = await join(base, code, 'Guest');
  // non-host start -> 403 (before anyone starts)
  const badStart = await start(base, code, guest);
  assert(badStart.status === 403, `${label}: non-host start -> 403 (got ${badStart.status}: ${badStart.text.slice(0, 120)})`);
  const goodStart = await start(base, code, host);
  assert(goodStart.status === 200, `${label}: host start -> 200 (got ${goodStart.status})`);
  // join after start -> 409
  const lateJoin = await req(base, 'POST', `/api/rooms/${code}/join`, { playerName: 'Late' });
  assert(lateJoin.status === 409, `${label}: join after start -> 409 (got ${lateJoin.status}: ${lateJoin.text.slice(0, 120)})`);
  // submit 0 -> 400
  const s0 = await submit(base, code, host, 0);
  assert(s0.status === 400, `${label}: submit 0 -> 400 (got ${s0.status}: ${s0.text.slice(0, 120)})`);
  // submit soldiers+1 (21) -> 400
  const sOver = await submit(base, code, host, 21);
  assert(sOver.status === 400, `${label}: submit soldiers+1=21 -> 400 (got ${sOver.status}: ${sOver.text.slice(0, 120)})`);
  // wrong token -> 401
  const wrongTok = await req(base, 'POST', `/api/rooms/${code}/submit`, { playerId: host.playerId, token: 'deadbeefwrong', troops: 1 });
  assert(wrongTok.status === 401, `${label}: wrong token submit -> 401 (got ${wrongTok.status}: ${wrongTok.text.slice(0, 120)})`);
  // sanity: legal submit works afterwards
  const okSub = await submit(base, code, host, 5);
  assert(okSub.status === 200, `${label}: legal submit after probes -> 200 (got ${okSub.status})`);
}

// ================= driver =================
async function withServer(fn) {
  const { child, base } = await spawnServer();
  try { return await fn(base); }
  finally { await killServer(child); }
}

async function main() {
  const overall = {};
  for (const k of [2, 3, 4, 5]) {
    const entry = { k, scenariosRun: [], finalStandings: '', invariantsPassed: true, leakChecksPassed: true, notes: '' };
    const notes = [];
    try {
      const a = await withServer((base) => scenarioA(base, k));
      entry.scenariosRun.push('A mixed full game');
      entry.finalStandings = `A: ${a.finalStandings} (winners ${a.winners}), rounds=${a.rounds}`;
      if (!a.leakOk) entry.leakChecksPassed = false;
      const leak = await withServer((base) => scenarioLeak(base, k));
      entry.scenariosRun.push('LEAK sentinel m=97/41');
      if (!leak.leakOk) entry.leakChecksPassed = false;
      await withServer((base) => scenarioB(base, k));
      entry.scenariosRun.push('B tie split');
      await withServer((base) => scenarioC(base, k));
      entry.scenariosRun.push('C all-in bust');
      notes.push(`A rounds=${a.rounds}; B/C/LEAK completed (see log)`);
    } catch (e) {
      fail(`k=${k} EXCEPTION: ${e.stack || e.message}`);
      entry.invariantsPassed = false; entry.leakChecksPassed = false;
      notes.push(`exception: ${e.message}`);
    }
    entry.notes = notes.join('; ');
    overall[k] = entry;
  }
  try {
    await withServer((base) => scenarioD(base));
  } catch (e) { fail(`D EXCEPTION: ${e.stack || e.message}`); }

  // invariantsPassed per k: recompute from failure list heuristic — any fail mentioning k=
  for (const k of [2, 3, 4, 5]) {
    const mine = failures.filter((f) => f.startsWith(`k=${k} `));
    // leak failures explicitly mention LEAK or leakprobe
    if (mine.some((f) => /LEAK|leakprobe/i.test(f))) overall[k].leakChecksPassed = false;
    if (mine.length > 0) overall[k].invariantsPassed = false;
    else if (overall[k].invariantsPassed !== false) overall[k].invariantsPassed = true;
  }

  console.log('\n================ REPORT ================');
  console.log(`checks passed (assert ok count): ${checksPassed}`);
  console.log(`failures (${failures.length}):`);
  failures.forEach((f, i) => console.log(`  [${i + 1}] ${f}`));
  for (const k of [2, 3, 4, 5]) {
    const e = overall[k];
    console.log(`k=${k}: scenarios=[${e.scenariosRun.join(', ')}] invariantsPassed=${e.invariantsPassed} leakPassed=${e.leakChecksPassed}`);
    console.log(`  finalStandings(A): ${e.finalStandings}`);
    console.log(`  notes: ${e.notes}`);
  }
  // machine-readable summary line for the harness
  console.log('JSONSUMMARY:' + JSON.stringify({ perPlayerCount: [2, 3, 4, 5].map((k) => overall[k]), failures, checksPassed }));
  process.exitCode = failures.length > 0 ? 1 : 0;
}

main().catch((e) => { console.error('FATAL', e); process.exitCode = 2; });
