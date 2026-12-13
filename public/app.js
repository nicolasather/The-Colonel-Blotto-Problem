/* Colonel Blotto — client UI (plain JS, REST + polling, no build step) */
(function () {
  'use strict';

  /* ---------------- constants & tiny helpers ---------------- */

  var POLL_MS = 800;
  var LS_ROOM_CODE = 'blotto_roomCode';
  var LS_PLAYER_ID = 'blotto_playerId';
  var LS_TOKEN = 'blotto_token';
  var LS_NAME = 'blotto_name';

  var PLAYER_COLORS = ['#8fa6c9', '#e08e79', '#a3b18a', '#e3c878', '#b49ac4', '#8fc1b5'];

  var CASTLE_PRESETS = {
    'even10':   [10, 10, 10, 10, 10],
    'many5':    [5, 5, 5, 5, 5, 5, 5, 5, 5, 5],
    'rising':   [1, 2, 3, 4, 5, 6, 7],
    'treasure': [15, 3, 8, 20, 5, 10]
  };

  function $(id) { return document.getElementById(id); }
  function appEl() { return $('app'); }

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function clampInt(v, lo, hi) {
    v = Math.round(Number(v));
    if (!isFinite(v)) v = lo;
    return Math.max(lo, Math.min(hi, v));
  }

  function storageGet(key) {
    try { return window.localStorage.getItem(key); } catch (e) { return null; }
  }
  function storageSet(key, value) {
    try { window.localStorage.setItem(key, value); } catch (e) { /* private mode: ignore */ }
  }
  function storageRemove(key) {
    try { window.localStorage.removeItem(key); } catch (e) { /* ignore */ }
  }

  /* ---------------- session / ui state ---------------- */

  var session = {
    roomCode: storageGet(LS_ROOM_CODE) || '',
    playerId: storageGet(LS_PLAYER_ID) || '',
    token: storageGet(LS_TOKEN) || '',
    name: storageGet(LS_NAME) || ''
  };

  var ui = {
    draft: 1,              // troops currently chosen in the controls
    lastCastleIndex: -1,   // castle index of the last rendered playing view
    lastPhase: '',         // phase of the last rendered view
    dragging: false,       // user is dragging the range slider right now
    pendingState: null,    // state received while dragging (rendered on release)
    submitting: false,
    pollTimer: null,
    polling: false,
    lastError: '',
    toastTimer: null
  };

  function hasSession() {
    return !!(session.roomCode && session.playerId && session.token);
  }

  function saveSession() {
    storageSet(LS_ROOM_CODE, session.roomCode);
    storageSet(LS_PLAYER_ID, session.playerId);
    storageSet(LS_TOKEN, session.token);
    storageSet(LS_NAME, session.name);
  }

  function clearSession() {
    session = { roomCode: '', playerId: '', token: '', name: '' };
    storageRemove(LS_ROOM_CODE);
    storageRemove(LS_PLAYER_ID);
    storageRemove(LS_TOKEN);
    storageRemove(LS_NAME);
    stopPolling();
    ui.lastCastleIndex = -1;
    ui.lastPhase = '';
    ui.pendingState = null;
  }

  /* ---------------- toast ---------------- */

  function showToast(message, kind) {
    var old = document.querySelector('.toast');
    if (old && old.parentNode) old.parentNode.removeChild(old);
    var el = document.createElement('div');
    el.className = 'toast' + (kind === 'error' ? ' error' : kind === 'ok' ? ' ok' : '');
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    el.textContent = message;
    document.body.appendChild(el);
    if (ui.toastTimer) window.clearTimeout(ui.toastTimer);
    ui.toastTimer = window.setTimeout(function () {
      if (el.parentNode) el.parentNode.removeChild(el);
    }, 3600);
  }

  /* ---------------- REST helpers ---------------- */

  function apiRequest(path, method, body) {
    var opts = { method: method, headers: { 'Content-Type': 'application/json' } };
    if (body != null) opts.body = JSON.stringify(body);
    return fetch(path, opts).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) {
          var msg = (data && data.error) ? String(data.error) : ('Lỗi máy chủ (mã ' + res.status + ')');
          throw new Error(msg);
        }
        return data;
      });
    });
  }

  function stateUrl() {
    var q = '?playerId=' + encodeURIComponent(session.playerId) +
            '&token=' + encodeURIComponent(session.token);
    return '/api/rooms/' + encodeURIComponent(session.roomCode) + '/state' + q;
  }

  function roomUrl(suffix) {
    return '/api/rooms/' + encodeURIComponent(session.roomCode) + suffix;
  }

  function pickPlayerId(data) {
    if (!data) return '';
    if (data.playerId) return String(data.playerId);
    if (data.hostPlayerId) return String(data.hostPlayerId);
    if (data.state && data.state.you && data.state.you.playerId) return String(data.state.you.playerId);
    return '';
  }

  function pickToken(data) {
    if (!data) return '';
    if (data.token) return String(data.token);
    if (data.hostToken) return String(data.hostToken);
    if (data.state && data.state.token) return String(data.state.token);
    return '';
  }

  function pickRoomCode(data) {
    if (!data) return '';
    if (data.roomCode) return String(data.roomCode);
    if (data.state && data.state.roomCode) return String(data.state.roomCode);
    return '';
  }

  /* ---------------- polling ---------------- */

  function startPolling() {
    stopPolling();
    ui.pollTimer = window.setInterval(refreshState, POLL_MS);
  }

  function stopPolling() {
    if (ui.pollTimer) {
      window.clearInterval(ui.pollTimer);
      ui.pollTimer = null;
    }
  }

  function refreshState() {
    if (!hasSession() || ui.polling) return;
    ui.polling = true;
    fetch(stateUrl(), { headers: { 'Accept': 'application/json' } })
      .then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (data) {
          if (!res.ok) {
            throw new Error((data && data.error) ? String(data.error) : ('Lỗi máy chủ (mã ' + res.status + ')'));
          }
          return data;
        });
      })
      .then(function (data) {
        var state = data && data.state ? data.state : data;
        if (state && state.phase) {
          ui.lastError = '';
          renderState(state);
        }
      })
      .catch(function (err) {
        if (!ui.lastError || ui.lastError !== err.message) {
          showToast('Chưa tải được trạng thái phòng: ' + err.message, 'error');
        }
        ui.lastError = err.message;
      })
      .then(function () { ui.polling = false; });
  }

  /* ---------------- view-model helpers ---------------- */

  function getYou(state) {
    if (!state) return null;
    if (state.you && state.you.playerId) return state.you;
    var players = state.players || [];
    for (var i = 0; i < players.length; i++) {
      if (players[i].isYou) {
        return { playerId: players[i].id, soldiers: players[i].soldiers, score: players[i].score };
      }
    }
    return state.you || null;
  }

  function getYouPlayer(state) {
    var you = getYou(state);
    var players = (state && state.players) || [];
    if (!you) return null;
    for (var i = 0; i < players.length; i++) {
      if (players[i].id === you.playerId) return players[i];
    }
    return null;
  }

  function isHost(state) {
    var you = getYou(state);
    if (!you) return false;
    if (state.hostId) return state.hostId === you.playerId;
    if (state.hostPlayerId) return state.hostPlayerId === you.playerId;
    var players = state.players || [];
    return players.length > 0 && players[0].id === you.playerId;
  }

  function colorForIndex(i) {
    return PLAYER_COLORS[i % PLAYER_COLORS.length];
  }

  function playerColor(state, playerId) {
    var players = (state && state.players) || [];
    for (var i = 0; i < players.length; i++) {
      if (players[i].id === playerId) return colorForIndex(i);
    }
    return '#a9a394';
  }

  function playerName(state, idOrName) {
    var players = (state && state.players) || [];
    for (var i = 0; i < players.length; i++) {
      if (players[i].id === idOrName) return players[i].name;
    }
    return String(idOrName);
  }

  function cfgPlayerCount(state) {
    var c = (state && state.config) || {};
    if (typeof c.playerCount === 'number') return c.playerCount;
    if (typeof c.k === 'number') return c.k;
    return state && state.players ? state.players.length : 0;
  }

  function cfgCastleCount(state) {
    var c = (state && state.config) || {};
    if (typeof c.n === 'number') return c.n;
    if (Array.isArray(c.castleValues)) return c.castleValues.length;
    return 0;
  }

  function cfgSoldiersPerPlayer(state) {
    var c = (state && state.config) || {};
    if (typeof c.soldiersPerPlayer === 'number') return c.soldiersPerPlayer;
    if (typeof c.m === 'number') return c.m;
    return 0;
  }

  function defaultTroops(state) {
    var you = getYou(state);
    var soldiers = you ? (you.soldiers || 0) : 0;
    if (soldiers <= 0) return 0;
    var n = cfgCastleCount(state) || 1;
    var remaining = Math.max(1, n - (state.castleIndex || 0));
    return clampInt(Math.floor(soldiers / remaining), 1, soldiers);
  }

  function normalizeStandings(state) {
    var arr = state ? state.standings : null;
    var winners = (state && state.winners) ? state.winners.slice() : null;
    if (arr && !Array.isArray(arr)) {
      winners = winners || arr.winners || null;
      arr = arr.standings || arr.rows || null;
    }
    if (!Array.isArray(arr) && state && Array.isArray(state.players)) {
      arr = state.players.map(function (p) {
        return { playerId: p.id, name: p.name, score: p.score, soldiers: p.soldiers };
      });
    }
    if (!Array.isArray(arr)) arr = [];
    if (!winners) {
      var max = -Infinity;
      arr.forEach(function (r) { if ((r.score || 0) > max) max = r.score || 0; });
      winners = arr.filter(function (r) { return (r.score || 0) === max; })
        .map(function (r) { return r.playerId || r.id; });
    }
    return { rows: arr, winners: winners };
  }

  /* ---------------- shared HTML snippets ---------------- */

  function headerHtml(title, subtitle) {
    return '<div class="hero-head">' +
      '<h1 class="pixel-title">' + escapeHtml(title || 'Colonel Blotto') + '</h1>' +
      '<p class="pixel-subtitle">' + escapeHtml(subtitle || 'Trò chơi chiến thuật nhiều người chơi') + '</p>' +
      '</div>';
  }

  function errorHtml() {
    if (!ui.lastError) return '';
    return '<div class="error-box" role="alert">' + escapeHtml(ui.lastError) + '</div>';
  }

  function phaseLabel(phase) {
    if (phase === 'playing') return 'Đang chơi';
    if (phase === 'ended') return 'Đã kết thúc';
    return 'Phòng chờ';
  }

  function roomBarHtml(state) {
    var phase = state.phase || 'lobby';
    return '<div class="room-bar">' +
      '<span class="room-code">Mã phòng<strong>' + escapeHtml(state.roomCode || session.roomCode) + '</strong></span>' +
      '<span class="phase-badge ' + escapeHtml(phase) + '">' + escapeHtml(phaseLabel(phase)) + '</span>' +
      '<button type="button" class="btn secondary" data-action="leave-room">Rời phòng</button>' +
      '</div>';
  }

  function castleArtHtml() {
    return '<div class="castle-art" aria-hidden="true">' +
      '<div class="flag-pole"></div><div class="flag"></div>' +
      '<div class="roof"><div class="merlon"></div><div class="merlon"></div><div class="merlon"></div><div class="merlon"></div><div class="merlon"></div></div>' +
      '<div class="tower-row"><div class="wall">' +
      '<div class="window left"></div><div class="window right"></div><div class="gate"></div>' +
      '</div></div></div>';
  }

  function castleStripHtml(state) {
    var cfg = state.config || {};
    var values = cfg.castleValues || [];
    var current = (typeof state.castleIndex === 'number') ? state.castleIndex : 0;
    var ended = state.phase === 'ended';
    var last = state.lastRound || null;
    var html = '<div class="castle-strip" aria-label="Danh sách các thành">';
    for (var i = 0; i < values.length; i++) {
      var cls = 'castle-tile';
      if (!ended && i === current) cls += ' current';
      else if (ended || i < current) cls += ' done';
      var dot = '';
      if (last && last.castleIndex === i && last.coWinners && last.coWinners.length) {
        var c = playerColor(state, last.coWinners[0]);
        dot = '<br><span class="winner-dot" style="background:' + c + '" title="Thành này vừa thuộc về ' +
          escapeHtml(playerName(state, last.coWinners[0])) + '"></span>';
      }
      html += '<div class="' + cls + '">' +
        '<div class="idx">THÀNH ' + (i + 1) + '</div>' +
        '<div class="val">' + escapeHtml(values[i]) + 'đ</div>' + dot +
        '</div>';
    }
    html += '</div>';
    return html;
  }

  function heroHtml(state) {
    var cfg = state.config || {};
    var n = cfgCastleCount(state);
    var idx = state.castleIndex || 0;
    var value = (typeof state.currentCastleValue === 'number')
      ? state.currentCastleValue
      : (cfg.castleValues ? cfg.castleValues[idx] : '?');
    return '<section class="panel castle-hero">' +
      '<div class="hero-label">Thành đang tranh chấp #' + (idx + 1) + ' / ' + n + '</div>' +
      castleArtHtml() +
      '<p class="hero-value">' + escapeHtml(value) + ' điểm</p>' +
      '<p class="hero-progress">Chốt lính bí mật — chỉ bạn biết số của mình</p>' +
      '</section>';
  }

  function lastRoundHtml(state) {
    var lr = state.lastRound;
    if (!lr) return '';
    var value = lr.castleValue;
    var winners = lr.coWinners || [];
    var names = winners.map(function (id) { return playerName(state, id); });
    var isTie = winners.length >= 2;
    var head, body;
    if (winners.length === 1) {
      head = 'Thành #' + (lr.castleIndex + 1) + ' thuộc về ' + names[0];
      body = escapeHtml(names[0]) + ' nhận đủ <strong>' + escapeHtml(value) + ' điểm</strong> và ' +
        '<strong>giữ lại ' + escapeHtml(lr.maxTroops) + ' lính</strong>. ' +
        'Những người còn lại nhận 0 điểm và mất toàn bộ lính đã gửi.';
    } else if (isTie) {
      var each = (lr.pointsAwarded && winners.length)
        ? lr.pointsAwarded[winners[0]]
        : Math.floor(value / winners.length);
      head = 'Hòa ở thành #' + (lr.castleIndex + 1) + '!';
      body = escapeHtml(names.join(', ')) + ' cùng gửi <strong>' + escapeHtml(lr.maxTroops) + ' lính</strong>, ' +
        'mỗi người nhận <strong>' + escapeHtml(each) + ' điểm</strong> (chia ' + escapeHtml(value) +
        ' cho ' + winners.length + ' người) và <strong>mất toàn bộ ' + escapeHtml(lr.maxTroops) + ' lính</strong>. ' +
        'Phần lẻ của phép chia bị bỏ.';
    } else {
      head = 'Thành #' + (lr.castleIndex + 1) + ' không có chủ';
      body = 'Không ai thắng thành này. Những người đã gửi lính đều mất số lính đã đưa vào.';
    }
    return '<section class="last-round-banner ' + (winners.length === 1 ? 'win' : isTie ? 'tie' : 'none') + '">' +
      '<h3>' + escapeHtml(head) + '</h3>' +
      '<p>' + body + '</p>' +
      '</section>';
  }

  function previousPanelHtml(state) {
    var prev = state.previousSubmissions;
    if (!prev) return '';
    var players = state.players || [];
    var parts = [];
    players.forEach(function (p) {
      var v = prev[p.id];
      if (typeof v === 'number') {
        parts.push('<span class="who" style="color:' + playerColor(state, p.id) + '">' +
          escapeHtml(p.name) + '</span> gửi <strong>' + escapeHtml(v) + '</strong>');
      } else {
        parts.push('<span class="who" style="color:' + playerColor(state, p.id) + '">' +
          escapeHtml(p.name) + '</span> không tham gia');
      }
    });
    if (!parts.length) return '';
    return '<section class="panel info-panel">' +
      '<h3>Lượt trước họ đã gửi</h3>' +
      '<p class="prev-submissions-line">' + parts.join(' <span class="arrow">·</span> ') + '</p>' +
      '<p class="dim">Theo luật tầm nhìn, bạn chỉ nhớ được nước đi của lượt ngay trước. Các lượt cũ hơn đã bị màn sương che khuất.</p>' +
      '</section>';
  }

  function playerCardHtml(state, player, index) {
    var m = cfgSoldiersPerPlayer(state);
    var color = colorForIndex(index);
    var pct = m > 0 ? clampInt(Math.round((player.soldiers / m) * 100), 0, 100) : 0;
    var broke = player.soldiers <= 0;
    var prev = state.previousSubmissions || null;
    var prevLine = '';
    if (prev && typeof prev[player.id] === 'number') {
      prevLine = '<div class="p-prev">Lượt trước gửi: <span class="num">' + escapeHtml(prev[player.id]) + '</span> lính</div>';
    }
    var status;
    if (broke) status = '<span class="p-submitted no">Hết lính — ngồi chờ</span>';
    else if (player.submitted) status = '<span class="p-submitted yes">✓ Đã chốt lính</span>';
    else status = '<span class="p-submitted no">… Chưa chốt</span>';

    return '<article class="player-card' + (player.isYou ? ' is-you' : '') + (broke ? ' broke' : '') + '">' +
      '<div class="p-color-bar" style="background:' + color + '"></div>' +
      '<div class="p-name-row"><span class="p-name">' + escapeHtml(player.name) + '</span>' +
      (player.isYou ? '<span class="you-badge">BẠN</span>' : '') + '</div>' +
      '<div class="p-stats"><span>Điểm<br><span class="num">' + escapeHtml(player.score) + '</span></span>' +
      '<span style="text-align:right">Lính còn<br><span class="num">' + escapeHtml(player.soldiers) + ' / ' + escapeHtml(m) + '</span></span></div>' +
      '<div class="soldier-bar-track" role="img" aria-label="Lính còn ' + escapeHtml(player.soldiers) + ' trên ' + escapeHtml(m) + '">' +
      '<div class="soldier-bar-fill" style="width:' + pct + '%;background-color:' + color + '"></div></div>' +
      status + prevLine +
      '</article>';
  }

  /* ---------------- landing view ---------------- */

  function presetOptionsHtml() {
    var opts = [
      ['even10', '5 thành — mỗi thành 10 điểm'],
      ['many5', '10 thành — mỗi thành 5 điểm'],
      ['rising', '7 thành tăng dần: 1 · 2 · 3 · 4 · 5 · 6 · 7'],
      ['treasure', '6 thành hỗn hợp: 15 · 3 · 8 · 20 · 5 · 10'],
      ['custom', 'Tùy chọn (nhập danh sách điểm)']
    ];
    return opts.map(function (o) {
      return '<option value="' + o[0] + '">' + escapeHtml(o[1]) + '</option>';
    }).join('');
  }

  function playerCountOptionsHtml() {
    var html = '';
    for (var i = 2; i <= 6; i++) {
      html += '<option value="' + i + '"' + (i === 2 ? ' selected' : '') + '>' + i + ' người chơi</option>';
    }
    return html;
  }

  function renderLanding() {
    ui.lastPhase = '';
    ui.lastCastleIndex = -1;
    var html =
      headerHtml('Colonel Blotto', 'Chiếm từng thành một — gửi lính bí mật, ai cao nhất thắng thành') +
      errorHtml() +
      '<div class="landing-grid">' +
        '<form class="panel form-card" id="create-form">' +
          '<h2>Tạo phòng mới</h2>' +
          '<div class="field"><label class="field-label" for="create-name">Tên của bạn</label>' +
          '<input type="text" id="create-name" maxlength="24" placeholder="Ví dụ: Đại tá Blotto" autocomplete="off" required></div>' +
          '<div class="row-2">' +
            '<div class="field"><label class="field-label" for="create-slots">Số người chơi</label>' +
            '<select id="create-slots">' + playerCountOptionsHtml() + '</select></div>' +
            '<div class="field"><label class="field-label" for="create-soldiers">Lính mỗi người</label>' +
            '<input type="number" id="create-soldiers" value="20" min="1" max="999"></div>' +
          '</div>' +
          '<div class="field"><label class="field-label" for="create-preset">Bộ thành</label>' +
          '<select id="create-preset">' + presetOptionsHtml() + '</select></div>' +
          '<div class="field" id="create-custom-wrap" hidden>' +
          '<label class="field-label" for="create-custom">Điểm từng thành (cách nhau dấu phẩy)</label>' +
          '<input type="text" id="create-custom" placeholder="10, 5, 15, 5, 20">' +
          '<div class="hint">Ví dụ: 10, 5, 15 — mỗi số là điểm của một thành, tranh chấp theo thứ tự.</div></div>' +
          '<button type="submit" class="btn">Tạo phòng &amp; chờ bạn bè</button>' +
        '</form>' +
        '<form class="panel form-card" id="join-form">' +
          '<h2>Vào phòng có sẵn</h2>' +
          '<div class="field"><label class="field-label" for="join-code">Mã phòng (6 chữ)</label>' +
          '<input type="text" id="join-code" maxlength="6" placeholder="ABCDEF" autocomplete="off" style="text-transform:uppercase" required></div>' +
          '<div class="field"><label class="field-label" for="join-name">Tên của bạn</label>' +
          '<input type="text" id="join-name" maxlength="24" placeholder="Ví dụ: Tướng Sally" autocomplete="off" required></div>' +
          '<button type="submit" class="btn sage-btn">Vào phòng</button>' +
          '<div class="hint" style="margin-top:10px">Mỗi người chơi mở một tab / một cửa sổ ẩn danh riêng là chơi được ngay trên cùng một máy.</div>' +
        '</form>' +
      '</div>' +
      '<section class="panel info-panel" style="margin-top:16px">' +
        '<h3>Luật chơi vắn tắt</h3>' +
        '<ul>' +
          '<li>Các thành được tranh chấp <strong>lần lượt từng thành một</strong>, mỗi thành chỉ đấu một lần.</li>' +
          '<li>Mỗi lượt, mọi người đồng thời gửi lính vào thành hiện tại (tối thiểu 1, không quá số lính còn). Mọi người chỉ biết ai đã chốt, không thấy số lính của nhau.</li>' +
          '<li><strong>Một người cao nhất duy nhất:</strong> chiếm thành, nhận đủ điểm và <strong>giữ lại toàn bộ lính</strong> đã gửi.</li>' +
          '<li><strong>Hai người trở lên cùng cao nhất:</strong> chia đều điểm (lấy phần nguyên), nhưng <strong>mất toàn bộ lính</strong> đã gửi. Người gửi ít hơn luôn nhận 0 điểm và mất lính.</li>' +
          '<li>Bạn chỉ thấy nước đi của <strong>lượt ngay trước</strong> — các lượt cũ hơn không còn nhớ được.</li>' +
          '<li>Hết lính thì không chơi được nữa. Tổng điểm cao nhất cuối ván là người thắng.</li>' +
        '</ul>' +
      '</section>';
    appEl().innerHTML = html;
    var nameInput = $('create-name');
    if (nameInput && session.name) nameInput.value = session.name;
  }

  /* ---------------- room views ---------------- */

  function lobbyHtml(state) {
    var cfg = state.config || {};
    var players = state.players || [];
    var slots = cfgPlayerCount(state) || players.length;
    var you = getYou(state);
    var host = isHost(state);
    var canStart = players.length >= 2;

    var items = '';
    for (var i = 0; i < slots; i++) {
      if (i < players.length) {
        var p = players[i];
        var tags = '';
        if (i === 0) tags += '<span class="host-tag">CHỦ PHÒNG</span>';
        if (you && p.id === you.playerId) tags += '<span class="you-badge">BẠN</span>';
        items += '<li><span class="winner-dot" style="background:' + colorForIndex(i) + '"></span>' +
          '<span>' + escapeHtml(p.name) + '</span>' + tags + '</li>';
      } else {
        items += '<li class="empty-slot"><span class="winner-dot" style="background:var(--line-soft)"></span>Chỗ trống…</li>';
      }
    }

    var values = (cfg.castleValues || []).join(' · ');
    var controls;
    if (host) {
      controls = '<button type="button" class="btn sage-btn" data-action="start-game"' +
        (canStart ? '' : ' disabled') + '>Bắt đầu ván đấu</button>' +
        (canStart ? '' : '<p class="hint" style="margin-top:8px">Cần ít nhất 2 người chơi để bắt đầu. Hãy chia mã phòng cho bạn bè (hoặc mở thêm tab mới).</p>');
    } else {
      controls = '<p>Chờ chủ phòng bắt đầu ván… (cần ít nhất 2 người)</p>';
    }

    return headerHtml() + errorHtml() + roomBarHtml(state) +
      '<section class="panel info-panel">' +
        '<h3>Phòng chờ — ' + escapeHtml(players.length) + '/' + escapeHtml(slots) + ' người</h3>' +
        '<p>' + escapeHtml(cfgPlayerCount(state)) + ' người chơi · ' + escapeHtml(cfgCastleCount(state)) + ' thành (' + escapeHtml(values) + ' điểm) · mỗi người ' + escapeHtml(cfgSoldiersPerPlayer(state)) + ' lính</p>' +
        '<ul class="lobby-players">' + items + '</ul>' +
        controls +
      '</section>' +
      '<section class="panel info-panel"><p class="dim">Chia mã phòng ở trên cho bạn bè. Trên cùng máy: mở thêm tab mới (hoặc cửa sổ ẩn danh) và bấm “Vào phòng có sẵn”.</p></section>';
  }

  function submitPanelHtml(state, youPlayer) {
    var you = getYou(state);
    if (!you) {
      return '<section class="panel info-panel"><h3>Gửi lính</h3>' +
        '<p>Bạn đang xem với tư cách khán giả. Hãy vào phòng bằng tên riêng để tham gia.</p></section>';
    }
    if (!youPlayer || youPlayer.soldiers <= 0) {
      return '<section class="panel info-panel"><h3>Gửi lính</h3>' +
        '<p>Bạn đã hết lính — không thể tham gia các lượt còn lại. Ngồi chờ xem diễn biến nhé.</p></section>';
    }
    var max = youPlayer.soldiers;
    var draft = clampInt(ui.draft, 1, max);
    var already = !!youPlayer.submitted;
    var half = clampInt(Math.ceil(max / 2), 1, max);

    return '<section class="panel submit-panel">' +
      '<h3>Gửi lính vào thành #' + ((state.castleIndex || 0) + 1) + '</h3>' +
      '<p class="submit-hint">Bạn còn <strong>' + escapeHtml(max) + '</strong> lính. Chọn số lính đưa vào thành này ' +
      '(tối thiểu 1). Nước đi được giữ bí mật cho đến khi mọi người chốt xong' +
      (already ? '; bạn có thể đổi nước đi trước khi lượt khóa.' : '.') + '</p>' +
      '<div class="troop-controls">' +
        '<div>' +
          '<label class="field-label" for="troop-range">Kéo để chọn lính</label>' +
          '<input type="range" id="troop-range" min="1" max="' + max + '" step="1" value="' + draft + '">' +
          '<div class="range-scale"><span>1</span><span>' + escapeHtml(max) + '</span></div>' +
          '<div class="quick-btns">' +
            '<button type="button" class="quick-btn" data-action="quick" data-value="1">Tối thiểu (1)</button>' +
            '<button type="button" class="quick-btn" data-action="quick" data-value="' + half + '">Một nửa (' + half + ')</button>' +
            '<button type="button" class="quick-btn" data-action="quick" data-value="' + max + '">Tất cả (' + max + ')</button>' +
          '</div>' +
        '</div>' +
        '<div class="troop-number-wrap">' +
          '<label class="field-label" for="troop-number">Hoặc nhập số lính</label>' +
          '<input type="number" id="troop-number" min="1" max="' + max + '" step="1" value="' + draft + '" inputmode="numeric">' +
        '</div>' +
        '<div>' +
          '<button type="button" class="btn" data-action="submit-troops" id="submit-btn" style="width:100%">' +
          (ui.submitting ? 'Đang gửi…' : already ? 'Đổi nước đi' : 'Chốt nước đi') + '</button>' +
        '</div>' +
      '</div>' +
      '<div class="submit-status ' + (already ? 'done' : 'pending') + '" role="status">' +
      (already ? '✓ Bạn đã chốt ở lượt này. Chờ mọi người chốt xong…' : 'Chưa chốt — hãy chọn số lính rồi bấm “Chốt nước đi”.') +
      '</div>' +
      '</section>';
  }

  function playingHtml(state) {
    var players = state.players || [];
    var youPlayer = getYouPlayer(state);
    var cards = players.map(function (p, i) { return playerCardHtml(state, p, i); }).join('');
    var submitted = (typeof state.submittedCount === 'number')
      ? state.submittedCount
      : players.filter(function (p) { return p.submitted; }).length;
    var active = (typeof state.activeCount === 'number')
      ? state.activeCount
      : players.filter(function (p) { return p.soldiers > 0; }).length;

    return headerHtml() + errorHtml() + roomBarHtml(state) +
      castleStripHtml(state) +
      heroHtml(state) +
      lastRoundHtml(state) +
      previousPanelHtml(state) +
      '<p class="section-title">Người chơi — đã chốt ' + escapeHtml(submitted) + '/' + escapeHtml(active) + '</p>' +
      '<div class="players-grid">' + cards + '</div>' +
      submitPanelHtml(state, youPlayer);
  }

  function endedHtml(state) {
    var norm = normalizeStandings(state);
    var you = getYou(state);
    var winners = norm.winners;

    // rank with ties sharing the same rank
    var rows = norm.rows.slice().sort(function (a, b) { return (b.score || 0) - (a.score || 0); });
    var trs = rows.map(function (r, idx) {
      var pid = r.playerId || r.id;
      var higher = rows.filter(function (x) { return (x.score || 0) > (r.score || 0); }).length;
      var rank = higher + 1;
      var isWinner = winners.indexOf(pid) !== -1;
      return '<tr' + (isWinner ? ' class="winner-row"' : '') + '>' +
        '<td class="rank">#' + rank + '</td>' +
        '<td>' + escapeHtml(r.name) + (you && pid === you.playerId ? ' <span class="you-badge">BẠN</span>' : '') +
          (isWinner ? ' <span class="host-tag" style="margin-left:6px">THẮNG</span>' : '') + '</td>' +
        '<td>' + escapeHtml(r.soldiers != null ? r.soldiers : 0) + '</td>' +
        '<td class="score">' + escapeHtml(r.score) + '</td>' +
        '</tr>';
    }).join('');

    var winnerNames = winners.map(function (id) { return playerName(state, id); });
    var banner;
    if (winnerNames.length === 1) banner = 'Người thắng cuộc: ' + winnerNames[0] + '!';
    else if (winnerNames.length > 1) banner = 'Đồng chiến thắng: ' + winnerNames.join(', ') + '!';
    else banner = 'Ván đấu kết thúc — không có người thắng.';

    return headerHtml() + errorHtml() + roomBarHtml(state) +
      castleStripHtml(state) +
      '<p class="winner-banner">' + escapeHtml(banner) + '</p>' +
      lastRoundHtml(state) +
      '<section class="panel info-panel">' +
        '<h3>Bảng xếp hạng cuối ván</h3>' +
        '<table class="standings-table"><thead><tr><th>Hạng</th><th>Người chơi</th><th>Lính còn</th><th>Điểm</th></tr></thead>' +
        '<tbody>' + trs + '</tbody></table>' +
        '<div class="action-row"><button type="button" class="btn" data-action="new-room">Tạo phòng mới</button></div>' +
      '</section>';
  }

  /* ---------------- rendering orchestration ---------------- */

  function renderState(state) {
    if (!state || !state.phase) return;
    session.roomCode = state.roomCode || session.roomCode;

    if (ui.dragging && state.phase === 'playing') {
      ui.pendingState = state;
      return;
    }

    var phaseChanged = state.phase !== ui.lastPhase;
    var castleChanged = state.castleIndex !== ui.lastCastleIndex;

    // remember focus so re-renders every 800ms don't steal the caret
    var ae = document.activeElement;
    var focusId = ae && ae.id ? ae.id : '';
    var selStart = null, selEnd = null;
    try {
      if (ae && (ae.id === 'troop-number' || ae.id === 'join-code' || ae.id === 'create-custom')) {
        selStart = ae.selectionStart; selEnd = ae.selectionEnd;
      }
    } catch (e) { /* some input types throw */ }

    if (phaseChanged || castleChanged) {
      ui.draft = defaultTroops(state);
    } else {
      var you = getYou(state);
      if (you && you.soldiers > 0) {
        ui.draft = clampInt(ui.draft, 1, you.soldiers);
      }
    }
    ui.lastCastleIndex = state.castleIndex;
    ui.lastPhase = state.phase;

    var html;
    if (state.phase === 'lobby') html = lobbyHtml(state);
    else if (state.phase === 'ended') html = endedHtml(state);
    else html = playingHtml(state);

    appEl().innerHTML = html;

    if (focusId && (focusId === 'troop-number' || focusId === 'troop-range')) {
      var next = $(focusId);
      if (next) {
        next.focus();
        try {
          if (focusId === 'troop-number' && selStart != null && next.setSelectionRange) {
            next.setSelectionRange(selStart, selEnd);
          }
        } catch (e) { /* ignore */ }
      }
    }
  }

  /* ---------------- actions ---------------- */

  function enterRoom(data, fallbackName) {
    session.roomCode = pickRoomCode(data) || session.roomCode;
    session.playerId = pickPlayerId(data) || session.playerId;
    session.token = pickToken(data) || session.token;
    session.name = fallbackName || session.name;
    saveSession();
    ui.lastError = '';
    var state = data && data.state ? data.state : null;
    if (state) renderState(state);
    startPolling();
    if (state) refreshState();
  }

  function parseCastleValues(form) {
    var preset = form.preset.value;
    if (preset === 'custom') {
      var raw = form.custom.value.trim();
      if (!raw) throw new Error('Hãy nhập danh sách điểm các thành, ví dụ: 10, 5, 15.');
      var parts = raw.split(',').map(function (s) { return s.trim(); }).filter(function (s) { return s.length > 0; });
      var values = parts.map(function (s) {
        var n = Number(s);
        if (!isFinite(n) || Math.floor(n) !== n) throw new Error('Điểm mỗi thành phải là số nguyên.');
        return n;
      });
      if (values.length === 0) throw new Error('Hãy nhập ít nhất một thành.');
      return values;
    }
    return (CASTLE_PRESETS[preset] || CASTLE_PRESETS.even10).slice();
  }

  function onCreateRoom(ev) {
    ev.preventDefault();
    var form = ev.target;
    var name = form.elements['create-name'].value.trim();
    if (!name) { ui.lastError = 'Hãy nhập tên của bạn.'; renderLanding(); return; }
    var playerCount = clampInt(form.elements['create-slots'].value, 2, 6);
    var soldiers = Math.round(Number(form.elements['create-soldiers'].value));
    if (!isFinite(soldiers) || soldiers < 1) {
      ui.lastError = 'Số lính mỗi người phải là số nguyên ≥ 1.'; renderLanding(); return;
    }
    var castleValues;
    try {
      castleValues = parseCastleValues({
        preset: form.elements['create-preset'],
        custom: form.elements['create-custom']
      });
    } catch (e) {
      ui.lastError = e.message; renderLanding(); return;
    }
    ui.lastError = '';
    apiRequest('/api/rooms', 'POST', {
      hostName: name,
      playerCount: playerCount,
      castleValues: castleValues,
      soldiersPerPlayer: soldiers
    }).then(function (data) {
      enterRoom(data, name);
      showToast('Đã tạo phòng ' + session.roomCode + '. Chia mã này cho bạn bè!', 'ok');
      if (!session.token) {
        showToast('Phòng đã tạo nhưng máy chủ chưa cấp token cho chủ phòng — hãy thử tải lại trang.', 'error');
      }
    }).catch(function (err) {
      ui.lastError = err.message;
      renderLanding();
    });
  }

  function onJoinRoom(ev) {
    ev.preventDefault();
    var form = ev.target;
    var code = form.elements['join-code'].value.trim().toUpperCase();
    var name = form.elements['join-name'].value.trim();
    if (!code) { ui.lastError = 'Hãy nhập mã phòng.'; renderLanding(); return; }
    if (!name) { ui.lastError = 'Hãy nhập tên của bạn.'; renderLanding(); return; }
    session.name = name;
    storageSet(LS_NAME, name);
    ui.lastError = '';
    apiRequest('/api/rooms/' + encodeURIComponent(code) + '/join', 'POST', { playerName: name })
      .then(function (data) {
        session.roomCode = code;
        enterRoom(data, name);
        showToast('Đã vào phòng ' + session.roomCode + '.', 'ok');
      })
      .catch(function (err) {
        ui.lastError = err.message;
        renderLanding();
      });
  }

  function onStartGame() {
    if (!hasSession()) return;
    apiRequest(roomUrl('/start'), 'POST', { playerId: session.playerId, token: session.token })
      .then(function (data) {
        var state = data && data.state ? data.state : null;
        if (state) renderState(state); else refreshState();
        showToast('Ván đấu bắt đầu!', 'ok');
      })
      .catch(function (err) { showToast(err.message, 'error'); });
  }

  function syncTroopInputs(value) {
    var range = $('troop-range');
    var number = $('troop-number');
    if (range) range.value = String(value);
    if (number && document.activeElement !== number) number.value = String(value);
    else if (number) number.value = String(value);
  }

  function readDraftFromInputs() {
    var number = $('troop-number');
    var range = $('troop-range');
    var raw = number ? number.value : (range ? range.value : '');
    var n = Math.round(Number(raw));
    return isFinite(n) ? n : ui.draft;
  }

  function onSubmitTroops() {
    if (ui.submitting) return;
    var troops = readDraftFromInputs();
    ui.draft = troops;
    if (!Number.isInteger(troops) || troops < 1) {
      showToast('Số lính gửi phải là số nguyên tối thiểu 1.', 'error');
      return;
    }
    ui.submitting = true;
    var btn = $('submit-btn');
    if (btn) { btn.disabled = true; btn.textContent = 'Đang gửi…'; }
    apiRequest(roomUrl('/submit'), 'POST', {
      playerId: session.playerId,
      token: session.token,
      troops: troops
    }).then(function (data) {
      ui.submitting = false;
      var state = data && data.state ? data.state : null;
      if (state) renderState(state); else refreshState();
      showToast('Đã chốt ' + troops + ' lính vào thành hiện tại.', 'ok');
    }).catch(function (err) {
      ui.submitting = false;
      showToast(err.message, 'error');
      refreshState();
    });
  }

  function onLeaveRoom() {
    clearSession();
    renderLanding();
  }

  /* ---------------- delegated events ---------------- */

  function onAppClick(ev) {
    var target = ev.target;
    var btn = target && target.closest ? target.closest('[data-action]') : null;
    if (!btn) return;
    var action = btn.getAttribute('data-action');
    if (action === 'leave-room' || action === 'new-room') {
      onLeaveRoom();
    } else if (action === 'start-game') {
      onStartGame();
    } else if (action === 'submit-troops') {
      onSubmitTroops();
    } else if (action === 'quick') {
      var v = Math.round(Number(btn.getAttribute('data-value')));
      if (isFinite(v)) {
        ui.draft = v;
        syncTroopInputs(v);
      }
    }
  }

  function onAppInput(ev) {
    var t = ev.target;
    if (!t || !t.id) return;
    if (t.id === 'troop-range' || t.id === 'troop-number') {
      var v = Math.round(Number(t.value));
      if (isFinite(v)) {
        ui.draft = v;
        syncTroopInputs(v);
      }
    } else if (t.id === 'join-code') {
      t.value = t.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
    }
  }

  function onAppPointerDown(ev) {
    var t = ev.target;
    if (t && t.id === 'troop-range') ui.dragging = true;
  }

  function onAppPointerUp(ev) {
    var t = ev.target;
    if (t && t.id === 'troop-range') {
      ui.dragging = false;
      if (ui.pendingState) {
        var s = ui.pendingState;
        ui.pendingState = null;
        renderState(s);
      }
    }
  }

  function onAppChange(ev) {
    var t = ev.target;
    if (t && t.id === 'create-preset') {
      var wrap = $('create-custom-wrap');
      if (wrap) wrap.hidden = t.value !== 'custom';
    }
    if (t && t.id === 'troop-range') onAppPointerUp(ev);
  }

  function onAppSubmit(ev) {
    var form = ev.target;
    if (!form || !form.id) return;
    if (form.id === 'create-form') onCreateRoom(ev);
    else if (form.id === 'join-form') onJoinRoom(ev);
  }

  function bindEvents() {
    var root = appEl();
    root.addEventListener('click', onAppClick);
    root.addEventListener('input', onAppInput);
    root.addEventListener('change', onAppChange);
    root.addEventListener('submit', onAppSubmit);
    root.addEventListener('pointerdown', onAppPointerDown);
    root.addEventListener('pointerup', onAppPointerUp);
  }

  /* ---------------- boot ---------------- */

  function boot() {
    bindEvents();
    renderLanding();
    if (hasSession()) {
      startPolling();
      refreshState();
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
