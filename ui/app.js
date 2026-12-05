(() => {
  const $ = (s) => document.querySelector(s);
  let ws, state = null;

  // Playhead anchor from the server; the display is extrapolated every frame.
  const anchor = { beats: 0, at: 0, bpm: null, playing: false };
  let shown = 0;          // last displayed beats (never drifts backwards by a hair)
  let lcdBpm = null;      // tempo estimated from position updates when none is known

  // Per-viewer UI conveniences (which songs are expanded, sidebar shown).
  const store = {
    get(k, d) { try { const v = localStorage.getItem('logicset.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem('logicset.' + k, JSON.stringify(v)); } catch { /* private mode */ } },
  };
  const expanded = new Set(store.get('expanded', []));
  let autoExpanded = null; // the playing song we expanded automatically

  function connect() {
    ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
    ws.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.type === 'state') { state = msg; setAnchor(msg.position, msg.tempo); renderAll(); }
      else if (msg.type === 'position' && state) {
        const { type, ...rest } = msg;
        Object.assign(state, rest);
        setAnchor(msg.position, msg.tempo);
        renderState();
      }
    };
    ws.onclose = () => { state = null; sig.setlist = sig.tiles = ''; renderStatus(true); setTimeout(connect, 1000); };
  }
  const send = (o) => ws && ws.readyState === 1 && ws.send(JSON.stringify(o));

  function setAnchor(p, tempo) {
    const now = performance.now();
    if (anchor.playing && p.playing && anchor.at) {
      const dt = (now - anchor.at) / 1000, db = p.beats - anchor.beats;
      if (dt > 0.05 && db > 0 && db < 4) {
        const est = (db / dt) * 60;
        lcdBpm = lcdBpm ? lcdBpm * 0.8 + est * 0.2 : est;
      }
    }
    anchor.beats = p.beats; anchor.at = now; anchor.playing = p.playing;
    anchor.bpm = tempo || p.bpm || lcdBpm || 120; // Logic's project tempo when known
  }

  function playheadNow() {
    if (!anchor.playing) return (shown = anchor.beats);
    const dt = Math.min(0.5, (performance.now() - anchor.at) / 1000); // don't run away if updates stop
    // Show what you hear: Logic's audio comes out a little after its MIDI clock.
    const delay = (((state && state.settings.visualDelayMs) || 0) + ((state && state.outputLatencyMs) || 0)) / 1000;
    const est = anchor.beats + (dt - delay) * (anchor.bpm / 60);
    // Small backwards corrections are hidden; real jumps (> 1/4 beat) show at once.
    if (est < shown && shown - est < 0.25) return shown;
    return (shown = est);
  }

  // ---------- model helpers ----------
  const songOf = (k) => state.setlist.find((s) => s.key === k);
  /** The song shown in the main area: the playing one, else the first. */
  const focusSong = () => songOf(state.play.songKey) || state.setlist[0] || null;
  const curEntry = () => {
    const s = songOf(state.play.songKey);
    return s ? s.entries.find((e) => e.id === state.play.entryId) || null : null;
  };
  const barsOf = (startB, endB) => (endB != null ? Math.round(((endB - startB) / state.meter.qBar) * 10) / 10 : null);
  const fmtBars = (n) => (n == null ? '' : `${n} bar${n === 1 ? '' : 's'}`);
  const songBars = (s) => {
    if (s.entries.some((e) => e.endBeats == null)) return null;
    return Math.round(s.entries.reduce((a, e) => a + (e.endBeats - e.startBeats), 0) / state.meter.qBar);
  };
  const isManualQueue = () => state.queued && state.queued.kind === 'manual';
  /** What plays after the current entry (queued target, or the arrangement's next). */
  function upNext() {
    const q = state.queued;
    if (q) return { songKey: q.target.songKey, entryId: q.target.entryId, name: q.target.name, songName: q.target.songName, stop: q.action === 'stop' };
    const s = songOf(state.play.songKey);
    if (!s) return null;
    const i = s.entries.findIndex((e) => e.id === state.play.entryId);
    if (i >= 0 && s.entries[i + 1]) return { songKey: s.key, entryId: s.entries[i + 1].id, name: s.entries[i + 1].name, songName: s.name };
    return null;
  }

  // ---------- rendering ----------
  const sig = { setlist: '', tiles: '' };
  let dragging = false;
  function renderAll() {
    renderStatus(false);
    $('#projectName').textContent = (state.project && state.project.name) || '—';
    $('#loopKeyHint').textContent = keyLabel(state.settings.loopKey);
    $('#loopBtn').title = `Loop the current section (${keyLabel(state.settings.loopKey)}${state.settings.loopShortcut ? `, or ${state.settings.loopShortcut} anywhere` : ''})`;
    maybeAutoExpand();
    if (!dragging) {
      const s1 = JSON.stringify([state.setlist.map((s) => [s.key, s.custom, s.entries.map((e) => [e.id, e.key, e.endBeats])]), [...expanded], state.meter.qBar]);
      if (s1 !== sig.setlist) { sig.setlist = s1; renderSetlist(); }
      renderTilesIfChanged();
    }
    renderState();
    $('#quantize').value = state.settings.quantize;
  }

  function renderStatus(disconnected) {
    const el = $('#status');
    if (disconnected || !state) { el.innerHTML = '<span class="bad">server offline</span>'; return; }
    const b = state.bridge;
    const pill = (ok, label) => `<span class="${ok ? 'ok' : 'bad'}">${label}</span>`;
    el.innerHTML = [
      pill(b.connected, 'bridge'),
      pill(b.trusted, 'accessibility'),
      pill(b.logicRunning, 'logic'),
      `<span class="${b.midi ? 'ok' : ''}">${b.midi ? 'MIDI clock' : 'LCD sync'}</span>`,
      state.settings.seamless ? '<span class="ok" title="Queued jumps use Logic\'s cycle: gapless, on the beat">seamless</span>' : '',
    ].join('') + (state.lastError ? `<span class="bad" title="${esc(state.lastError)}">error</span>` : '');
  }

  function maybeAutoExpand() {
    // Show the playing song's sections in the sidebar (once per song change).
    const k = state.play.songKey;
    if (k && k !== autoExpanded) { autoExpanded = k; if (!expanded.has(k)) { expanded.add(k); saveExpanded(); } }
  }
  const saveExpanded = () => store.set('expanded', [...expanded]);

  // ----- sidebar: songs + their arrangements -----
  function renderSetlist() {
    const root = $('#songs');
    root.innerHTML = '';
    state.setlist.forEach((song, si) => {
      const li = document.createElement('li');
      li.className = 'song';
      li.dataset.song = song.key;
      const open = expanded.has(song.key);
      li.classList.toggle('open', open);
      const bars = songBars(song);
      li.innerHTML = `<div class="song-row">
          <span class="grip" title="Drag to reorder">&#8942;&#8942;</span>
          <button class="chev" title="Show sections">&#9656;</button>
          <span class="snum">${si + 1}</span>
          <span class="sname">${esc(song.name)}</span>
          <span class="smeta">${song.custom ? '<em title="Custom arrangement">custom</em>' : ''}${bars != null ? `${bars} bars` : ''}</span>
          <span class="sbadge"></span>
        </div>`;
      const row = li.querySelector('.song-row');
      li.querySelector('.chev').addEventListener('click', (e) => { e.stopPropagation(); toggleExpand(song.key); });
      pressable(row, (e) => send({ cmd: 'jumpSong', songKey: song.key, now: e.shiftKey }), () => send({ cmd: 'jumpSong', songKey: song.key, now: true }), '.grip, .chev');

      if (open) {
        const ul = document.createElement('ol');
        ul.className = 'entries';
        song.entries.forEach((en, ei) => {
          const item = document.createElement('li');
          item.className = 'entry';
          item.dataset.song = song.key; item.dataset.entry = en.id;
          item.innerHTML = `<span class="grip" title="Drag to reorder">&#8942;&#8942;</span>
            <span class="enum">${ei + 1}</span>
            <span class="ename">${esc(en.name)}</span>
            <span class="emeta">bar ${en.position[0]}${en.endBeats != null ? ` · ${fmtBars(barsOf(en.startBeats, en.endBeats))}` : ''}</span>
            <span class="ebadge"></span>
            <button class="mini dup" title="Play this section again right after">&#10697;</button>
            <button class="mini del" title="Remove from the arrangement">&#10005;</button>`;
          pressable(item, (e) => send({ cmd: 'jump', songKey: song.key, entryId: en.id, now: e.shiftKey }), () => send({ cmd: 'jump', songKey: song.key, entryId: en.id, now: true }), '.grip, .mini');
          item.querySelector('.dup').addEventListener('click', (e) => {
            e.stopPropagation();
            const list = song.entries.map(pickEntry); list.splice(ei + 1, 0, { key: en.key });
            editArrangement(song, list);
          });
          item.querySelector('.del').addEventListener('click', (e) => {
            e.stopPropagation();
            if (song.entries.length <= 1) return;
            const list = song.entries.map(pickEntry); list.splice(ei, 1);
            editArrangement(song, list);
          });
          ul.appendChild(item);
        });
        sortable(ul, '.entry', (from, to) => {
          const list = song.entries.map(pickEntry);
          list.splice(to, 0, list.splice(from, 1)[0]);
          editArrangement(song, list);
        });
        li.appendChild(ul);

        const tools = document.createElement('div');
        tools.className = 'entry-tools';
        tools.innerHTML = `<select class="add"><option value="">+ Add section…</option>${song.sections.map((s) => `<option value="${esc(s.key)}">${esc(s.name)} · bar ${s.position[0]}</option>`).join('')}</select>
          ${song.custom ? '<button class="mini reset" title="Back to the timeline order">Reset</button>' : ''}`;
        tools.querySelector('.add').addEventListener('change', (e) => {
          if (!e.target.value) return;
          editArrangement(song, [...song.entries.map(pickEntry), { key: e.target.value }]);
        });
        const reset = tools.querySelector('.reset');
        if (reset) reset.addEventListener('click', () => send({ cmd: 'resetArrangement', songKey: song.key }));
        li.appendChild(tools);
      }
      root.appendChild(li);
    });
    sortable(root, '.song', (from, to) => {
      const order = state.setlist.map((s) => s.key);
      order.splice(to, 0, order.splice(from, 1)[0]);
      // Show the new order right away; the server confirms it.
      state.setlist = order.map(songOf);
      sig.setlist = ''; renderAll();
      send({ cmd: 'setlistOrder', order });
    });
    if (!state.setlist.length) root.innerHTML = '<li class="hint pad">No songs yet.</li>';
  }
  const pickEntry = (e) => ({ id: e.id, key: e.key });
  function editArrangement(song, list) {
    send({ cmd: 'arrangement', songKey: song.key, entries: list });
  }
  function toggleExpand(k) {
    if (expanded.has(k)) expanded.delete(k); else expanded.add(k);
    saveExpanded(); renderAll();
  }
  $('#expandAll').addEventListener('click', () => {
    if (!state) return;
    const allOpen = state.setlist.every((s) => expanded.has(s.key));
    state.setlist.forEach((s) => (allOpen ? expanded.delete(s.key) : expanded.add(s.key)));
    saveExpanded(); renderAll();
  });

  // ----- main area: the focused song's arrangement as tiles -----
  function renderTilesIfChanged() {
    const song = focusSong();
    const s = JSON.stringify(song ? [song.key, song.entries.map((e) => [e.id, e.name, e.endBeats])] : null);
    if (s !== sig.tiles) { sig.tiles = s; renderTiles(song); }
  }
  function renderTiles(song) {
    const root = $('#sections'), empty = $('#empty');
    root.innerHTML = '';
    $('#tilesSong').textContent = song ? song.name : '';
    $('#tilesInfo').textContent = song ? `${song.entries.length} section${song.entries.length === 1 ? '' : 's'}${song.custom ? ' · custom arrangement' : ''}` : '';
    if (!song) {
      empty.classList.remove('hidden');
      empty.innerHTML = emptyMessage();
      return;
    }
    empty.classList.add('hidden');
    song.entries.forEach((en, i) => {
      const b = document.createElement('button');
      b.className = 'tile';
      b.dataset.song = song.key; b.dataset.entry = en.id;
      const bars = barsOf(en.startBeats, en.endBeats);
      b.innerHTML = `<div class="top"><span class="num">${i + 1}</span><span class="badge"></span></div>
        <div class="name">${esc(en.name)}</div>
        <div class="pos">bar ${en.position[0]}${bars != null ? ` · ${fmtBars(bars)}` : ''}</div>
        <div class="fill"></div><div class="countdown"></div>`;
      // Tap = queued jump (quantized). Long-press / shift-click = jump immediately.
      pressable(b, (e) => {
        // Show the tap right away; the server's state follows within milliseconds.
        if (state.position.playing && !e.shiftKey && state.settings.quantize !== 'now') b.classList.toggle('queued');
        send({ cmd: 'jump', songKey: song.key, entryId: en.id, now: e.shiftKey });
      }, () => { b.classList.add('flash'); send({ cmd: 'jump', songKey: song.key, entryId: en.id, now: true }); });
      b.addEventListener('animationend', () => b.classList.remove('flash'));
      root.appendChild(b);
    });
  }

  function emptyMessage() {
    const b = state.bridge;
    if (!b.connected) return 'Bridge not running. Run <b>npm run build:bridge</b>.';
    if (!b.trusted) return 'Grant <b>Accessibility</b> permission in System Settings › Privacy &amp; Security › Accessibility (to Terminal / Electron / LogicSet), then restart LogicSet.';
    if (!b.logicRunning) return 'Open <b>Logic Pro</b> with a project.';
    if (state.markerReason === 'marker_list_not_found')
      return 'Could not find the marker list. In Logic open <b>Navigate › Open Marker List</b> (or the List Editors pane › Marker tab) and leave it open, then press ↻.';
    return 'No markers in this project. Add some (Option-&apos;) and they will appear here.';
  }

  /** Discrete state: names, classes, badges. Runs on each server message. */
  let lastNow = null;
  function renderState() {
    if (!dragging) renderTilesIfChanged();
    const { play, queued, loop } = state;
    const playSong = songOf(play.songKey);
    const cur = curEntry();
    const nowName = cur ? cur.name : play.sectionKey ? play.sectionKey.replace(/@.*/, '') : (state.setlist.length ? (anchor.beats < 1e-3 ? 'Ready' : 'Between sections') : '—');
    const nowEl = $('#nowName');
    if (nowEl.textContent !== nowName) {
      nowEl.textContent = nowName;
      if (lastNow !== null) { nowEl.classList.remove('enter'); void nowEl.offsetWidth; nowEl.classList.add('enter'); }
    }
    lastNow = nowName;
    $('#nowSong').textContent = playSong ? playSong.name.toUpperCase() : 'NOW PLAYING';
    $('#loopTag').classList.toggle('hidden', !loop.on);
    $('#loopBtn').classList.toggle('on', !!loop.on);
    $('.now').classList.toggle('looping', !!loop.on);

    const nx = upNext();
    const otherSong = nx && nx.songKey !== play.songKey;
    $('#nextName').textContent = loop.on ? `${loop.name} (loop)` : nx ? (otherSong ? `${nx.songName} › ${nx.name}` : nx.name) : '—';
    $('#nextLabel').textContent = loop.on ? 'LOOPING' : queued ? (queued.action === 'stop' ? 'STOP · THEN' : queued.kind === 'auto' ? 'NEXT' : queued.cycle === 'natural' ? 'NEXT' : 'JUMPING TO') : 'NEXT';
    $('.next').classList.toggle('queued', isManualQueue() && queued.cycle !== 'natural');
    $('.next').classList.toggle('looping', !!loop.on);

    // tiles + sidebar entries share the same badge logic
    const curIdx = playSong ? playSong.entries.findIndex((e) => e.id === play.entryId) : -1;
    const mark = (el, songKey, entryId, badgeSel) => {
      const isCur = songKey === play.songKey && entryId === play.entryId && !!entryId;
      const isQ = !!queued && queued.target.songKey === songKey && queued.target.entryId === entryId;
      const isLoop = loop.on && isCur;
      el.classList.toggle('current', isCur);
      el.classList.toggle('looping', isLoop);
      el.classList.toggle('queued', isQ && queued.kind === 'manual');
      el.classList.toggle('upnext', isQ && queued.kind === 'auto');
      const badge = el.querySelector(badgeSel);
      if (badge) badge.textContent = isLoop ? 'LOOP' : isCur ? (state.position.playing ? 'NOW' : 'CUED') : isQ ? (queued.kind === 'auto' ? (queued.action === 'stop' ? 'CUE' : 'NEXT') : queued.deferred ? 'NEXT BAR' : queued.cycle === 'armed' ? 'ARMED' : 'QUEUED') : '';
      return isCur;
    };
    document.querySelectorAll('.tile').forEach((t, i) => {
      const isCur = mark(t, t.dataset.song, t.dataset.entry, '.badge');
      t.classList.toggle('past', t.dataset.song === play.songKey && curIdx >= 0 && i < curIdx);
      if (!isCur) t.querySelector('.fill').style.transform = 'scaleX(0)';
      if (!t.classList.contains('queued')) t.querySelector('.countdown').style.transform = 'scaleX(0)';
    });
    document.querySelectorAll('.entry').forEach((t) => mark(t, t.dataset.song, t.dataset.entry, '.ebadge'));
    document.querySelectorAll('.song').forEach((li) => {
      const k = li.dataset.song;
      const isCur = k === play.songKey;
      const isQ = !!queued && queued.target.songKey === k && !isCur;
      li.classList.toggle('current', isCur);
      li.classList.toggle('queued', isQ && queued.kind === 'manual');
      li.classList.toggle('upnext', isQ && queued.kind === 'auto');
      li.querySelector('.sbadge').textContent = isCur ? (state.position.playing ? 'NOW' : 'CUED') : isQ ? (queued.kind === 'auto' ? 'NEXT' : 'QUEUED') : '';
    });
  }

  /** Continuous state: progress, clock, countdown. Runs every animation frame. */
  const els = {};
  function frame() {
    requestAnimationFrame(frame);
    if (!state) return;
    els.progress ??= $('#progressBar'); els.clock ??= $('#clock'); els.count ??= $('#countdown'); els.beats ??= $('#beatDots');
    const { queued, meter, loop } = state;
    const beats = playheadNow();
    const cur = curEntry() || (loop.on ? { startBeats: loop.startBeats, endBeats: loop.endBeats } : null);

    let pct = 0;
    if (cur && cur.endBeats != null && cur.endBeats > cur.startBeats)
      pct = Math.max(0, Math.min(1, (beats - cur.startBeats) / (cur.endBeats - cur.startBeats)));
    els.progress.style.transform = `scaleX(${pct})`;
    const curTile = document.querySelector('.tile.current .fill');
    if (curTile) curTile.style.transform = `scaleX(${pct})`;

    // Beats here are quarter notes; bar/beat follow Logic's time signature.
    const bpb = meter.num;
    const bar = Math.floor(beats / meter.qBar + 1e-6) + 1;
    const beat = Math.min(bpb, Math.floor((beats - (bar - 1) * meter.qBar) / meter.qBeat + 1e-6) + 1);
    const bpm = state.tempo || state.position.bpm;
    const bpmText = bpm ? (Number.isInteger(bpm) ? bpm : +bpm.toFixed(2)) : null;
    els.clock.textContent = `${bar}.${beat} · ${meter.num}/${meter.den}${bpmText ? ` · ${bpmText} bpm` : ''}`;
    // Beat dots: current beat lit while playing.
    if (els.beats.childElementCount !== bpb) els.beats.innerHTML = '<i></i>'.repeat(bpb);
    [...els.beats.children].forEach((d, i) => d.classList.toggle('on', anchor.playing && i === beat - 1));
    els.beats.classList.toggle('playing', anchor.playing);

    // Countdown to the next section / queued jump / loop point.
    const target = loop.on ? loop.endBeats : queued ? queued.atBeats : cur && cur.endBeats != null ? cur.endBeats : null;
    if (target != null && anchor.playing) {
      const left = Math.max(0, target - beats);
      const beatsLeft = left / meter.qBeat, barsLeft = left / meter.qBar;
      els.count.textContent = barsLeft <= 1 ? `${Math.ceil(beatsLeft - 1e-6) || 0}` : `${Math.ceil(barsLeft - 1e-6)} bars`;
      els.count.classList.toggle('final', barsLeft <= 1);
      if (queued && queued.kind === 'manual') {
        const span = Math.max(meter.qBar, Math.min(queued.atBeats - (cur ? cur.startBeats : 0), 8 * meter.qBar));
        const t = document.querySelector('.tile.queued .countdown');
        if (t) t.style.transform = `scaleX(${Math.max(0, Math.min(1, left / span))})`;
      }
    } else { els.count.textContent = ''; els.count.classList.remove('final'); }
  }

  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const keyLabel = (k) => (!k ? '—' : k === ' ' ? 'Space' : k.length === 1 ? k.toUpperCase() : k);

  // ---------- interaction helpers ----------
  /** Tap → onTap(e); hold 450 ms → onLong(). Ignores presses that start on `ignoreSel`. */
  function pressable(el, onTap, onLong, ignoreSel) {
    let timer, long = false, start = null;
    el.addEventListener('pointerdown', (e) => {
      if (e.button > 0 || (ignoreSel && e.target.closest(ignoreSel))) { start = null; return; }
      long = false; start = { x: e.clientX, y: e.clientY };
      timer = setTimeout(() => { long = true; onLong(); }, 450);
    });
    el.addEventListener('pointermove', (e) => {
      if (start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 10) { clearTimeout(timer); start = null; } // scrolling
    });
    el.addEventListener('pointerup', (e) => {
      clearTimeout(timer);
      if (!start || long) return;
      start = null;
      onTap(e);
    });
    el.addEventListener('pointerleave', () => { clearTimeout(timer); start = null; });
    el.addEventListener('pointercancel', () => { clearTimeout(timer); start = null; });
    el.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  /** Drag-to-reorder the direct children of `list` matching `sel`, by their .grip. */
  function sortable(list, sel, onMove) {
    const items = () => [...list.children].filter((c) => c.matches(sel));
    list.querySelectorAll(`:scope > ${sel} > .grip, :scope > ${sel} > .song-row > .grip`).forEach((grip) => {
      grip.addEventListener('pointerdown', (e) => {
        if (e.button > 0) return;
        e.preventDefault(); e.stopPropagation();
        const item = grip.closest(sel);
        const all = items();
        const from = all.indexOf(item);
        const rects = all.map((x) => x.getBoundingClientRect());
        const h = rects[from].height + (all.length > 1 ? Math.max(0, (rects[1] ? rects[1].top - rects[0].bottom : 0)) : 0);
        const y0 = e.clientY;
        let to = from;
        dragging = true;
        grip.setPointerCapture(e.pointerId);
        item.classList.add('dragging');
        list.classList.add('sorting');
        const move = (ev) => {
          const dy = ev.clientY - y0;
          item.style.transform = `translateY(${dy}px)`;
          const mid = rects[from].top + rects[from].height / 2 + dy;
          to = from;
          rects.forEach((r, i) => {
            if (i < from && mid < r.top + r.height / 2) to = Math.min(to, i);
            if (i > from && mid > r.top + r.height / 2) to = Math.max(to, i);
          });
          all.forEach((x, i) => {
            if (x === item) return;
            const shift = i >= to && i < from ? h : i <= to && i > from ? -h : 0;
            x.style.transform = shift ? `translateY(${shift}px)` : '';
          });
        };
        const up = () => {
          grip.removeEventListener('pointermove', move);
          grip.removeEventListener('pointerup', up);
          grip.removeEventListener('pointercancel', up);
          all.forEach((x) => (x.style.transform = ''));
          item.classList.remove('dragging');
          list.classList.remove('sorting');
          dragging = false;
          if (to !== from) onMove(from, to);
          else renderAll();
        };
        grip.addEventListener('pointermove', move);
        grip.addEventListener('pointerup', up);
        grip.addEventListener('pointercancel', up);
      });
    });
  }

  // ---------- controls ----------
  document.querySelectorAll('footer [data-cmd]').forEach((b) => b.addEventListener('click', () => send({ cmd: b.dataset.cmd })));
  $('#loopBtn').addEventListener('click', () => send({ cmd: 'loop' }));
  $('#quantize').addEventListener('change', (e) => send({ cmd: 'settings', settings: { quantize: e.target.value } }));

  const layout = $('.layout');
  const narrow = () => window.matchMedia('(max-width: 900px)').matches;
  layout.classList.toggle('no-setlist', !store.get('setlistShown', true));
  $('#setlistBtn').addEventListener('click', () => {
    if (narrow()) layout.classList.toggle('drawer');
    else { layout.classList.toggle('no-setlist'); store.set('setlistShown', !layout.classList.contains('no-setlist')); }
  });
  layout.addEventListener('click', (e) => { if (layout.classList.contains('drawer') && !e.target.closest('.setlist')) layout.classList.remove('drawer'); });

  window.addEventListener('keydown', (e) => {
    if (e.target.closest('dialog') || e.target.matches('input, select, textarea') || e.metaKey || e.ctrlKey || e.altKey) return;
    if (!state) return;
    const lk = state.settings.loopKey;
    if (lk && e.key.toLowerCase() === String(lk).toLowerCase()) { e.preventDefault(); return send({ cmd: 'loop' }); }
    const n = Number(e.key);
    if (e.code.startsWith('Digit') && n >= 1 && n <= 9) {
      const song = focusSong(); const en = song && song.entries[n - 1];
      return en && send({ cmd: 'jump', songKey: song.key, entryId: en.id, now: e.shiftKey });
    }
    if (e.key === 'ArrowRight') send({ cmd: 'next' });
    else if (e.key === 'ArrowLeft') send({ cmd: 'prev' });
    else if (e.key === 'ArrowDown') { e.preventDefault(); send({ cmd: 'nextSong' }); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); send({ cmd: 'prevSong' }); }
    else if (e.key === ' ') { e.preventDefault(); send({ cmd: 'toggle' }); }
    else if (e.key === 'Escape') send({ cmd: 'cancel' });
  });

  const dlg = $('#settings');
  const f = dlg.querySelector('form');
  // The loop key field records the next key you press.
  f.elements.loopKey.addEventListener('keydown', (e) => {
    if (e.key === 'Tab') return;
    e.preventDefault();
    if (e.key === 'Backspace' || e.key === 'Delete') { e.target.value = ''; return; }
    if (['Shift', 'Control', 'Alt', 'Meta', 'Escape', 'Enter'].includes(e.key)) return;
    if (/^[0-9]$/.test(e.key) || [' ', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) { e.target.value = ''; e.target.placeholder = 'that key is taken'; return; }
    e.target.value = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  });
  $('#settingsBtn').addEventListener('click', () => {
    if (!state) return;
    for (const [k, v] of Object.entries(state.settings)) {
      const el = f.elements[k]; if (!el) continue;
      if (el.type === 'checkbox') el.checked = !!v; else el.value = v ?? '';
    }
    const j = state.lastJump;
    const how = { mmc: 'MMC', dialog: 'Go to Position', cycle: 'seamless (Logic cycle)', natural: 'straight on' };
    $('#jumpInfo').textContent = j ? `Last jump: ${how[j.method] || j.method}${j.method === 'cycle' ? ', on the beat' : j.latencyMs ? `, landed in ${j.latencyMs} ms` : ''}` : '';
    $('#lanUrls').innerHTML = state.lanUrls.length ? 'Open on iPad/phone: ' + state.lanUrls.map((u) => `<b>${u}</b>`).join(', ') : '';
    dlg.showModal();
  });
  $('#saveSettings').addEventListener('click', () => {
    send({ cmd: 'settings', settings: {
      follow: f.elements.follow.checked,
      songEnd: f.elements.songEnd.value,
      loopKey: f.elements.loopKey.value || state.settings.loopKey,
      loopShortcut: f.elements.loopShortcut.value.trim(),
      beatsPerBar: Number(f.elements.beatsPerBar.value),
      divisionsPerBeat: Number(f.elements.divisionsPerBeat.value),
      seamless: f.elements.seamless.checked,
      minArmMs: Number(f.elements.minArmMs.value),
      lateClicks: f.elements.lateClicks.value,
      visualDelayMs: Number(f.elements.visualDelayMs.value),
      leadMs: Number(f.elements.leadMs.value),
      navStrategy: f.elements.navStrategy.value,
      activate: f.elements.activate.checked,
      adaptiveLead: f.elements.adaptiveLead.checked,
      tempo: f.elements.tempo.value ? Number(f.elements.tempo.value) : null,
      fps: Number(f.elements.fps.value),
    } });
  });

  connect();
  requestAnimationFrame(frame);
})();
