(() => {
  const $ = (s) => document.querySelector(s);
  let ws, state = null;

  function connect() {
    ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
    ws.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.type === 'state') { state = msg; renderAll(); }
      else if (msg.type === 'position' && state) {
        Object.assign(state, { position: msg.position, currentIndex: msg.currentIndex, queued: msg.queued });
        renderLive();
      }
    };
    ws.onclose = () => { renderStatus(true); setTimeout(connect, 1000); };
  }
  const send = (o) => ws && ws.readyState === 1 && ws.send(JSON.stringify(o));

  // ---------- rendering ----------
  function renderAll() {
    renderStatus(false);
    renderSections();
    renderLive();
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
      b.innerHTML = `<div class="name">${esc(s.name)}</div><div class="pos">${s.position.join(' ')}</div><div class="fill"></div>`;
      // Tap = queued jump (quantized). Long-press / shift-click = jump immediately.
      let timer, long = false;
      b.addEventListener('pointerdown', () => { long = false; timer = setTimeout(() => { long = true; send({ cmd: 'jump', index: i, now: true }); }, 450); });
      b.addEventListener('pointerup', (e) => { clearTimeout(timer); if (!long) send({ cmd: 'jump', index: i, now: e.shiftKey }); });
      b.addEventListener('pointerleave', () => clearTimeout(timer));
      b.addEventListener('contextmenu', (e) => e.preventDefault());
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

  function renderLive() {
    const { position, currentIndex, queued, sections, settings } = state;
    const cur = sections[currentIndex];
    $('#nowName').textContent = cur ? cur.name : (sections.length ? 'Before first marker' : '—');

    let pct = 0;
    if (cur && cur.endBeats != null && cur.endBeats > cur.startBeats)
      pct = Math.max(0, Math.min(1, (position.beats - cur.startBeats) / (cur.endBeats - cur.startBeats)));
    $('#progressBar').style.width = `${pct * 100}%`;

    const bar = Math.floor(position.beats / settings.beatsPerBar) + 1;
    const beat = Math.floor(position.beats % settings.beatsPerBar) + 1;
    $('#clock').textContent = `${bar}.${beat}${position.bpm ? `  ${position.bpm.toFixed(1)} bpm` : ''}${position.playing ? ' ▶' : ''}`;

    if (queued && sections[queued.index]) {
      const beatsLeft = Math.max(0, queued.atBeats - position.beats);
      const barsLeft = Math.ceil(beatsLeft / settings.beatsPerBar - 1e-6);
      $('#nextInfo').textContent = `Next: ${sections[queued.index].name} in ${barsLeft} bar${barsLeft === 1 ? '' : 's'}`;
    } else $('#nextInfo').textContent = '';

    document.querySelectorAll('.tile').forEach((t) => {
      const i = Number(t.dataset.index);
      t.classList.toggle('current', i === currentIndex);
      t.classList.toggle('past', i < currentIndex);
      t.classList.toggle('queued', !!queued && queued.index === i);
      t.querySelector('.fill').style.width = i === currentIndex ? `${pct * 100}%` : '0';
    });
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
    $('#jumpInfo').textContent = j ? `Last jump: ${j.method === 'mmc' ? 'MMC' : 'Go to Position'}, landed in ${j.latencyMs} ms` : '';
    $('#lanUrls').innerHTML = state.lanUrls.length ? 'Open on iPad/phone: ' + state.lanUrls.map((u) => `<b>${u}</b>`).join(', ') : '';
    dlg.showModal();
  });
  $('#saveSettings').addEventListener('click', () => {
    const f = dlg.querySelector('form');
    send({ cmd: 'settings', settings: {
      beatsPerBar: Number(f.elements.beatsPerBar.value),
      divisionsPerBeat: Number(f.elements.divisionsPerBeat.value),
      leadMs: Number(f.elements.leadMs.value),
      navStrategy: f.elements.navStrategy.value,
      activate: f.elements.activate.checked,
      adaptiveLead: f.elements.adaptiveLead.checked,
      tempo: f.elements.tempo.value ? Number(f.elements.tempo.value) : null,
      fps: Number(f.elements.fps.value),
    } });
  });

  connect();
})();
