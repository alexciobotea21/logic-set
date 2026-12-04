(() => {
  const $ = (s) => document.querySelector(s);
  let ws, state = null, sectionsSig = '';

  // Playhead anchor from the server; the display is extrapolated every frame.
  const anchor = { beats: 0, at: 0, bpm: null, playing: false };
  let shown = 0;          // last displayed beats (never drifts backwards by a hair)
  let lcdBpm = null;      // tempo estimated from position updates when none is known

  function connect() {
    ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
    ws.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.type === 'state') { state = msg; setAnchor(msg.position, msg.tempo); renderAll(); }
      else if (msg.type === 'position' && state) {
        Object.assign(state, { position: msg.position, currentIndex: msg.currentIndex, queued: msg.queued, tempo: msg.tempo, meter: msg.meter });
        setAnchor(msg.position, msg.tempo);
        renderState();
      }
    };
    ws.onclose = () => { state = null; sectionsSig = ''; renderStatus(true); setTimeout(connect, 1000); };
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

  // ---------- rendering ----------
  function renderAll() {
    renderStatus(false);
    const sig = JSON.stringify(state.sections.map((s) => [s.name, s.position, s.endBeats]));
    if (sig !== sectionsSig) { sectionsSig = sig; renderSections(); }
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

  function renderSections() {
    const root = $('#sections'), empty = $('#empty');
    root.innerHTML = '';
    if (!state.sections.length) {
      empty.classList.remove('hidden');
      empty.innerHTML = emptyMessage();
      return;
    }
    empty.classList.add('hidden');
    state.sections.forEach((s, i) => {
      const b = document.createElement('button');
      b.className = 'tile';
      b.dataset.index = i;
      const bars = s.endBeats != null ? Math.round(((s.endBeats - s.startBeats) / state.meter.qBar) * 10) / 10 : null;
      b.innerHTML = `<div class="top"><span class="num">${i + 1}</span><span class="badge"></span></div>
        <div class="name">${esc(s.name)}</div>
        <div class="pos">bar ${s.position[0]}${bars != null ? ` · ${bars} bar${bars === 1 ? '' : 's'}` : ''}</div>
        <div class="fill"></div><div class="countdown"></div>`;
      // Tap = queued jump (quantized). Long-press / shift-click = jump immediately.
      let timer, long = false;
      b.addEventListener('pointerdown', () => { long = false; timer = setTimeout(() => { long = true; b.classList.add('flash'); send({ cmd: 'jump', index: i, now: true }); }, 450); });
      b.addEventListener('pointerup', (e) => {
        clearTimeout(timer);
        if (long) return;
        // Show the tap right away; the server's state follows within milliseconds.
        if (state.position.playing && !e.shiftKey && state.settings.quantize !== 'now') b.classList.toggle('queued');
        send({ cmd: 'jump', index: i, now: e.shiftKey });
      });
      b.addEventListener('pointerleave', () => clearTimeout(timer));
      b.addEventListener('contextmenu', (e) => e.preventDefault());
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

  /** Discrete state: names, classes. Runs on each server message. */
  let lastCurrent = null;
  function renderState() {
    const { currentIndex, queued, sections } = state;
    const cur = sections[currentIndex];
    const nowName = cur ? cur.name : (sections.length ? 'Before first marker' : '—');
    if ($('#nowName').textContent !== nowName) {
      $('#nowName').textContent = nowName;
      if (lastCurrent !== null) { const n = $('#nowName'); n.classList.remove('enter'); void n.offsetWidth; n.classList.add('enter'); }
    }
    lastCurrent = currentIndex;

    const nextIdx = queued ? queued.index : (currentIndex + 1 < sections.length ? currentIndex + 1 : null);
    const next = nextIdx != null ? sections[nextIdx] : null;
    $('#nextName').textContent = next ? next.name : '—';
    $('#nextLabel').textContent = queued ? (queued.cycle === 'natural' ? 'NEXT' : 'JUMPING TO') : 'NEXT';
    $('.next').classList.toggle('queued', !!queued && queued.cycle !== 'natural');

    document.querySelectorAll('.tile').forEach((t) => {
      const i = Number(t.dataset.index);
      t.classList.toggle('current', i === currentIndex);
      t.classList.toggle('past', i < currentIndex);
      t.classList.toggle('queued', !!queued && queued.index === i);
      const badge = t.querySelector('.badge');
      badge.textContent = i === currentIndex ? 'NOW' : queued && queued.index === i ? (queued.deferred ? 'NEXT BAR' : queued.cycle === 'armed' ? 'ARMED' : 'QUEUED') : '';
      if (i !== currentIndex) t.querySelector('.fill').style.transform = 'scaleX(0)';
      if (!(queued && queued.index === i)) t.querySelector('.countdown').style.transform = 'scaleX(0)';
    });
  }

  /** Continuous state: progress, clock, countdown. Runs every animation frame. */
  const els = {};
  function frame() {
    requestAnimationFrame(frame);
    if (!state) return;
    els.progress ??= $('#progressBar'); els.clock ??= $('#clock'); els.count ??= $('#countdown'); els.beats ??= $('#beatDots');
    const { currentIndex, queued, sections, meter } = state;
    const beats = playheadNow();
    const cur = sections[currentIndex];

    let pct = 0;
    if (cur && cur.endBeats != null && cur.endBeats > cur.startBeats)
      pct = Math.max(0, Math.min(1, (beats - cur.startBeats) / (cur.endBeats - cur.startBeats)));
    els.progress.style.transform = `scaleX(${pct})`;
    const curTile = document.querySelector(`.tile[data-index="${currentIndex}"] .fill`);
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

    // Countdown to the next section / queued jump.
    const target = queued ? queued.atBeats : cur && cur.endBeats != null ? cur.endBeats : null;
    if (target != null && anchor.playing) {
      const left = Math.max(0, target - beats);
      const beatsLeft = left / meter.qBeat, barsLeft = left / meter.qBar;
      els.count.textContent = barsLeft <= 1 ? `${Math.ceil(beatsLeft - 1e-6) || 0}` : `${Math.ceil(barsLeft - 1e-6)} bars`;
      els.count.classList.toggle('final', barsLeft <= 1);
      if (queued) {
        const span = Math.max(meter.qBar, Math.min(queued.atBeats - (cur ? cur.startBeats : 0), 8 * meter.qBar));
        const t = document.querySelector(`.tile[data-index="${queued.index}"] .countdown`);
        if (t) t.style.transform = `scaleX(${Math.max(0, Math.min(1, left / span))})`;
      }
    } else { els.count.textContent = ''; els.count.classList.remove('final'); }
  }

  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // ---------- controls ----------
  document.querySelectorAll('footer [data-cmd]').forEach((b) => b.addEventListener('click', () => send({ cmd: b.dataset.cmd })));
  $('#quantize').addEventListener('change', (e) => send({ cmd: 'settings', settings: { quantize: e.target.value } }));

  window.addEventListener('keydown', (e) => {
    if (e.target.closest('dialog')) return;
    const n = Number(e.key);
    if (n >= 1 && n <= 9) return send({ cmd: 'jump', index: n - 1, now: e.shiftKey });
    if (e.key === 'ArrowRight') send({ cmd: 'next' });
    else if (e.key === 'ArrowLeft') send({ cmd: 'prev' });
    else if (e.key === ' ') { e.preventDefault(); send({ cmd: 'toggle' }); }
    else if (e.key === 'Escape') send({ cmd: 'cancel' });
  });

  const dlg = $('#settings');
  $('#settingsBtn').addEventListener('click', () => {
    if (!state) return;
    const f = dlg.querySelector('form');
    for (const [k, v] of Object.entries(state.settings)) {
      const el = f.elements[k]; if (!el) continue;
      if (el.type === 'checkbox') el.checked = !!v; else el.value = v ?? '';
    }
    const j = state.lastJump;
    const how = { mmc: 'MMC', dialog: 'Go to Position', cycle: 'seamless (Logic cycle)' };
    $('#jumpInfo').textContent = j ? `Last jump: ${how[j.method] || j.method}${j.method === 'cycle' ? ', on the beat' : `, landed in ${j.latencyMs} ms`}` : '';
    $('#lanUrls').innerHTML = state.lanUrls.length ? 'Open on iPad/phone: ' + state.lanUrls.map((u) => `<b>${u}</b>`).join(', ') : '';
    dlg.showModal();
  });
  $('#saveSettings').addEventListener('click', () => {
    const f = dlg.querySelector('form');
    send({ cmd: 'settings', settings: {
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
