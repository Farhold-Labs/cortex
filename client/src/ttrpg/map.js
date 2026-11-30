/**
 * Maps (v2.166.0, docs/ttrpg/README.md phase 5): an uploaded picture with a
 * square grid, tokens on squares, and fog: the squares the GM has revealed.
 * Fog is drawn over the map on players' screens; it isn't a secret from
 * someone who opens their browser's developer tools (decided 2026-11-25:
 * "drawn on the player's screen is enough"). Things that must stay secret
 * (monsters not yet seen) are GM-only tokens, which players never receive.
 * Coordinates are in the picture's own pixels; squares are whole numbers.
 */

export function blankMap(name, image) {
  return {
    schema: 1, name: name || 'Map', image,
    grid: { size: 70, offsetX: 0, offsetY: 0, show: true, color: '#000000', opacity: 0.35, feet: 5 },
    fog: { enabled: false, revealed: [] },
  };
}

export const TOKEN_COLORS = ['#e4572e', '#29335c', '#f3a712', '#669bbc', '#a8c686', '#8f2d56', '#ffffff', '#222222'];

export function blankToken({ mapId, name, color, x = 0, y = 0, size = 1, sheetId = null }) {
  return { schema: 1, mapId, name: name || 'Token', color: color || TOKEN_COLORS[0], x, y, size, sheetId };
}

/** Which square a point (picture pixels) is in. */
export function cellAt(px, py, grid) {
  const size = Math.max(4, Number(grid.size) || 70);
  return { x: Math.floor((px - (Number(grid.offsetX) || 0)) / size), y: Math.floor((py - (Number(grid.offsetY) || 0)) / size) };
}

/** A square's top-left corner in picture pixels. */
export function cellOrigin(cx, cy, grid) {
  const size = Math.max(4, Number(grid.size) || 70);
  return { x: (Number(grid.offsetX) || 0) + cx * size, y: (Number(grid.offsetY) || 0) + cy * size };
}

/** Where a token of `size` squares lands when dropped with its centre at a point. */
export function snapToken(px, py, size, grid) {
  const s = Math.max(4, Number(grid.size) || 70);
  const k = Math.max(1, Number(size) || 1);
  return cellAt(px - ((k - 1) * s) / 2, py - ((k - 1) * s) / 2, grid);
}

/** Squares moved, 5e style: a diagonal counts as one. */
export function squaresBetween(a, b) {
  return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
}

export const cellKey = (x, y) => `${x},${y}`;

/** How many squares the picture holds. */
export function gridSize(map) {
  const s = Math.max(4, Number(map.grid?.size) || 70);
  return {
    cols: Math.ceil(((map.image?.width || 0) - (Number(map.grid?.offsetX) || 0)) / s),
    rows: Math.ceil(((map.image?.height || 0) - (Number(map.grid?.offsetY) || 0)) / s),
  };
}

/** Reveal or hide squares; returns the new revealed list (sorted, no repeats). */
export function paintFog(revealed, cells, reveal) {
  const set = new Set(revealed || []);
  for (const c of cells) { const k = cellKey(c.x, c.y); if (reveal) set.add(k); else set.delete(k); }
  return [...set].sort();
}

/** Does a player see this token? Its own always; others only on revealed squares when there's fog. */
export function tokenVisibleToPlayer(token, map, userId, ownerId) {
  if (ownerId && ownerId === userId) return true;
  if (!map.fog?.enabled) return true;
  const revealed = new Set(map.fog.revealed || []);
  const k = Math.max(1, Number(token.size) || 1);
  for (let dx = 0; dx < k; dx++) for (let dy = 0; dy < k; dy++) if (revealed.has(cellKey(token.x + dx, token.y + dy))) return true;
  return false;
}

/**
 * A token's place in the encounter (v2.167.0): its combatant (by the
 * combatant it was made from, or the character sheet it shares), whether
 * it's their turn, and Bloodied or Down. A monster's state is what the
 * encounter says (players never see its HP); a character's comes from their
 * sheet when the viewer can read it, else from the encounter.
 */
export function tokenStatus(token, encounter, sheets = {}) {
  if (!encounter?.active) return { combatant: null, turn: false, status: null };
  const list = encounter.combatants || [];
  const c = (token.combatantId && list.find(x => x.id === token.combatantId))
    || (token.sheetId && list.find(x => x.sheetId === token.sheetId)) || byName(token, list);
  return { combatant: c, turn: !!c && encounter.round > 0 && encounter.turn === c.id, status: statusOf(c, token.sheetId, sheets) };
}

// A token put on the map by hand, or made for an earlier encounter whose
// combatant is gone (v2.173.0): the one combatant with its name, if exactly
// one has it, so a "Bat" token is this encounter's Bat. Two of a name match
// neither: the GM links them under the map.
function byName(token, list) {
  if (token.sheetId) return null;
  const key = (n) => String(n || '').trim().toLowerCase();
  const k = key(token.name);
  const same = k ? list.filter(x => key(x.name) === k) : [];
  return same.length === 1 ? same[0] : null;
}

// Bloodied or Down: from the character's sheet when the viewer can read it,
// else what the encounter says.
function statusOf(c, sheetId, sheets) {
  const sheet = sheetId ? sheets[sheetId] : null;
  if (sheet?.hp && Number(sheet.hp.max) > 0) {
    const hp = Number(sheet.hp.current) || 0;
    return hp <= 0 ? 'down' : hp <= Number(sheet.hp.max) / 2 ? 'bloodied' : null;
  }
  return c?.status || null;
}

/**
 * The order of attack (v2.171.0): the running encounter's combatants in the
 * order turns go. The encounter keeps them in initiative order and Next
 * turn walks the list, so the list is the order. Each gets its place, or
 * none if it loses its turn (a Down monster, as in nextTurn), and whose
 * turn it is now and next. Built from the table's half of the encounter
 * only, so a combatant the GM hasn't revealed never shows.
 */
export function turnOrder(encounter, sheets = {}) {
  if (!encounter?.active) return [];
  const list = encounter.combatants || [];
  const takesTurn = (c) => !(c.status === 'down' && c.kind === 'monster');
  const started = encounter.round > 0 && list.some(c => c.id === encounter.turn);
  let nextId = null;
  if (started) {
    const i = list.findIndex(c => c.id === encounter.turn);
    for (let step = 1; step <= list.length; step++) {
      const c = list[(i + step) % list.length];
      if (takesTurn(c)) { nextId = c.id; break; }
    }
    if (nextId === encounter.turn) nextId = null; // only one left
  }
  let n = 0;
  return list.map(c => ({
    combatant: c,
    place: takesTurn(c) ? ++n : null,
    initiative: c.initiative ?? null,
    status: statusOf(c, c.sheetId, sheets),
    now: started && c.id === encounter.turn,
    next: c.id === nextId,
  }));
}

/** The encounter a map follows: the running one the GM touched last. */
export function currentEncounter(encounters) {
  return (encounters || []).filter(e => e.body?.active)
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))[0] || null;
}

// ---- Bringing everyone to a map (v2.174.0) ----
//
// The GM's "Bring everyone here" writes `summon` into the map: { at, by, view },
// view being the part of the picture the GM was looking at ({ cx, cy, w, h },
// picture pixels). The map is the table's, so the summons reaches everyone the
// way any change to it does, sealed like the rest of it in an encrypted wave.

/** How long a summons still brings someone who opens the wave after it. */
export const SUMMON_FRESH_MS = 3 * 60 * 60 * 1000;

/** The newest summons on a map the table can see, still fresh: { mapId, name, summon } or null. */
export function latestSummon(maps, now = Date.now()) {
  let best = null;
  for (const m of maps || []) {
    const s = m?.body?.summon;
    if (m.audience !== 'table' || !s?.at) continue;
    const t = Date.parse(s.at);
    if (!Number.isFinite(t) || now - t > SUMMON_FRESH_MS || t - now > 5 * 60 * 1000) continue;
    if (!best || s.at > best.summon.at) best = { mapId: m.id, name: m.body.name || 'the map', summon: s };
  }
  return best;
}

/**
 * The view (x, y, zoom) that shows a GM's area in a box this size, centred:
 * all of it, but never smaller than `minZoom` (this screen's own fit of the
 * picture), so a GM's wide desktop view doesn't shrink the map on a phone.
 */
export function viewForArea(area, boxWidth, boxHeight, minZoom = 0) {
  const w = Math.max(1, Number(area?.w) || 1); const h = Math.max(1, Number(area?.h) || 1);
  const z = Math.max(0.05, Math.min(8, Math.max(Number(minZoom) || 0, Math.min(boxWidth / w, boxHeight / h))));
  return { z, x: boxWidth / 2 - (Number(area?.cx) || 0) * z, y: boxHeight / 2 - (Number(area?.cy) || 0) * z };
}
