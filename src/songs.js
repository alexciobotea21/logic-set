// Songs, sections and the setlist/arrangement model (pure functions, no I/O).
//
// Marker conventions (checked in this order):
//   1. Markers whose name starts with "#" start a song ("# Shakira"); every other
//      marker is a section of the song it falls in.
//   2. AbleSet style: markers whose name starts with ">" are sections; every other
//      marker starts a song.
//   3. Neither: the whole project is one song (named after the project) and every
//      marker is a section.
//
// The setlist store (saved per Logic project) holds the song order and, per song,
// an arrangement: an ordered list of entries { id, key } pointing at section keys.
// Entries may repeat a section or leave sections out.

const sectionKey = (name, pos) => `${name}@${pos.join('.')}`;

/**
 * @param markers [{ name, position:[bar,beat,div,tick], length? }] sorted or not
 * @param toBeats position -> quarter notes
 * @param lengthBeats length -> quarter notes
 * @param toBarPos quarter notes -> position
 * @param projectName used for the single-song case
 */
function parseSongs(markers, { toBeats, lengthBeats, toBarPos, projectName }) {
  const ms = markers
    .map((m, i) => ({ ...m, index: i, start: toBeats(m.position), name: String(m.name || '').trim() }))
    .sort((a, b) => a.start - b.start);
  const hasHash = ms.some((m) => m.name.startsWith('#'));
  const hasArrow = !hasHash && ms.some((m) => m.name.startsWith('>'));
  const isSong = (m) => (hasHash ? m.name.startsWith('#') : hasArrow ? !m.name.startsWith('>') : false);
  const clean = (n) => n.replace(/^[#>]\s*/, '').trim() || 'Untitled';

  let songMarkers = ms.filter(isSong);
  const sectionMarkers = ms.filter((m) => !isSong(m));
  const single = !hasHash && !hasArrow;
  if (single) songMarkers = ms.length ? [{ name: projectName || 'Song', start: ms[0].start, position: ms[0].position, implicit: true }] : [];

  const seen = {};
  const songs = songMarkers.map((sm, i) => {
    const next = songMarkers[i + 1];
    const start = sm.start;
    const end = next ? next.start : null;
    const name = sm.implicit ? sm.name : clean(sm.name);
    seen[name] = (seen[name] || 0) + 1;
    const key = seen[name] > 1 ? `${name}#${seen[name]}` : name;
    const inSong = sectionMarkers.filter((m) => m.start >= start - 1e-6 && (end == null || m.start < end - 1e-6));
    const secs = inSong.map((m) => ({ name: clean(m.name), position: m.position, start: m.start, length: m.length, markerIndex: m.index }));
    // Song marker before its first section: the gap is a section named after the song.
    if (!single && (!secs.length || secs[0].start > start + 1e-6)) secs.unshift({ name, position: sm.position, start, implicit: true, markerIndex: sm.index });
    const sections = secs.map((s, j) => {
      const nxt = secs[j + 1];
      const len = s.length ? lengthBeats(s.length) : 0;
      const sEnd = len > 0 ? s.start + len : nxt ? nxt.start : end;
      return {
        key: sectionKey(s.name, s.position || toBarPos(s.start)), name: s.name, position: s.position || toBarPos(s.start),
        startBeats: s.start, endBeats: sEnd, markerIndex: s.markerIndex,
      };
    });
    const last = sections[sections.length - 1];
    return { key, name, startBeats: start, endBeats: end != null ? end : last ? last.endBeats : null, sections };
  });
  return songs;
}

/** Default arrangement: every section once, in timeline order. Ids are deterministic. */
const defaultEntries = (song) => song.sections.map((s) => ({ id: `d:${s.key}`, key: s.key }));

/**
 * Resolve the stored setlist against the current songs.
 * @returns [{ ...song, custom, entries:[{ id, key, name, position, startBeats, endBeats }] }]
 */
function resolveSetlist(songs, store = {}) {
  const byKey = new Map(songs.map((s) => [s.key, s]));
  const order = (store.order || []).filter((k) => byKey.has(k));
  for (const s of songs) if (!order.includes(s.key)) order.push(s.key); // new songs go last
  return order.map((k) => {
    const song = byKey.get(k);
    const secByKey = new Map(song.sections.map((s) => [s.key, s]));
    const stored = (store.arrangements || {})[k];
    let entries = stored ? stored.filter((e) => secByKey.has(e.key)) : null;
    const custom = !!(entries && entries.length);
    if (!custom) entries = defaultEntries(song);
    return {
      ...song, custom,
      entries: entries.map((e) => ({ id: e.id, key: e.key, ...pick(secByKey.get(e.key)) })),
    };
  });
}
const pick = (s) => ({ name: s.name, position: s.position, startBeats: s.startBeats, endBeats: s.endBeats, markerIndex: s.markerIndex });

/** Song and section that contain `beats` (null if none). */
function locate(setlist, beats) {
  const eps = 1e-6;
  // Use timeline order (setlist order may differ).
  const song = [...setlist].sort((a, b) => a.startBeats - b.startBeats)
    .filter((s) => s.startBeats <= beats + eps).pop() || null;
  if (!song) return { song: null, section: null };
  const section = song.sections.filter((s) => s.startBeats <= beats + eps).pop() || null;
  if (song.endBeats != null && beats >= song.endBeats - eps && !section) return { song: null, section: null };
  return { song, section };
}

let idCounter = 0;
const newId = () => `e${Date.now().toString(36)}${(idCounter++).toString(36)}`;

module.exports = { parseSongs, resolveSetlist, locate, defaultEntries, sectionKey, newId };
