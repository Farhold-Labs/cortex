/**
 * Encounters (v2.160.0, docs/ttrpg/README.md phase 3). Two documents each:
 *  - the encounter, which the whole table reads: its name, the round, whose
 *    turn it is, and the order (names, initiative, conditions, and a monster's
 *    state as Bloodied or Down, never its hit points);
 *  - the GMs' half: each monster's hit points and AC, and combatants the GM
 *    hasn't revealed yet.
 * Only GMs write either. Players' initiative rolls carry a ref
 * (`enc:<encounter>:<combatant>`), which the GM's device finds and fills in.
 */
import { newId } from './dnd5e2024.js';

export function blankEncounter(name, gmDocId) {
  return { schema: 1, name: name || 'Encounter', active: true, round: 0, turn: null, gmDocId, combatants: [] };
}
export function blankEncounterGm(encounterId) {
  return { schema: 1, encounterId, stats: {}, hidden: [] };
}

export function combatant({ name, kind = 'other', ownerId = null, sheetId = null, monsterId = null, initBonus = 0 }) {
  return { id: newId(), name, kind, ownerId, sheetId, monsterId, initBonus: Number(initBonus) || 0, initiative: null, conditions: [], status: null };
}

export const initiativeRef = (encounterId, combatantId) => `enc:${encounterId}:${combatantId}`;
export const encounterRefPrefix = (encounterId) => `enc:${encounterId}:`;

/** 5e 2024: Bloodied at half hit points or fewer. */
export function statusFromHp(hp, max) {
  const h = Number(hp) || 0; const m = Number(max) || 0;
  if (m > 0 && h <= 0) return 'down';
  if (m > 0 && h <= m / 2) return 'bloodied';
  return null;
}

/** Highest initiative first; ties by initiative bonus, then the order they were added. Unrolled last. */
export function sortByInitiative(list) {
  return list.map((c, i) => [c, i]).sort(([a, ai], [b, bi]) => {
    const an = a.initiative == null ? -Infinity : a.initiative;
    const bn = b.initiative == null ? -Infinity : b.initiative;
    return bn - an || (b.initBonus || 0) - (a.initBonus || 0) || ai - bi;
  }).map(([c]) => c);
}

// Down monsters lose their turn; a PC at 0 HP still has one (death saves).
const takesTurn = (c) => !(c.status === 'down' && c.kind === 'monster');

/** Move to the next turn (or start round 1). Changes the encounter in place. */
export function nextTurn(e) {
  const list = e.combatants; const n = list.length;
  if (!list.some(takesTurn)) return e;
  if (!e.round || e.turn == null) { e.round = 1; e.turn = list.find(takesTurn).id; return e; }
  let i = list.findIndex(c => c.id === e.turn); let round = e.round;
  for (let step = 0; step < n; step++) {
    i++;
    if (i >= n) { i = 0; round++; }
    if (takesTurn(list[i])) { e.turn = list[i].id; e.round = round; return e; }
  }
  return e;
}

export function previousTurn(e) {
  const list = e.combatants; const n = list.length;
  if (!e.round || e.turn == null || !n) return e;
  let i = list.findIndex(c => c.id === e.turn); let round = e.round;
  if (i < 0) i = 0;
  for (let step = 0; step < n; step++) {
    i--;
    if (i < 0) { i = n - 1; round--; if (round < 1) return e; }
    if (takesTurn(list[i])) { e.turn = list[i].id; e.round = round; return e; }
  }
  return e;
}

/**
 * Fill initiative from players' rolls (the GM's device). The first roll per
 * combatant counts, and only its owner's: a re-roll for a better number
 * doesn't replace it. Returns how many were filled.
 */
export function applyInitiativeRolls(e, rolls, encounterId) {
  const prefix = encounterRefPrefix(encounterId);
  let filled = 0;
  const oldestFirst = [...rolls].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  for (const r of oldestFirst) {
    if (r.hidden || typeof r.ref !== 'string' || !r.ref.startsWith(prefix)) continue;
    const c = e.combatants.find(x => x.id === r.ref.slice(prefix.length));
    if (!c || c.initiative != null || !c.ownerId || c.ownerId !== r.rollerId) continue;
    c.initiative = r.total;
    filled++;
  }
  return filled;
}

// ---- Targeting (v2.172.0) ----
//
// An attack or damage roll aimed at someone in a running encounter carries
// a ref naming the encounter and the target: `hit:<encounter>:<combatant>`
// or `dmg:<encounter>:<combatant>`. The server stores and announces it like
// an initiative roll; the GM's device, which alone holds monsters' AC and hit
// points, works out hit or miss and offers to apply the damage.

export const targetRef = (kind, encounterId, combatantId) => `${kind === 'attack' ? 'hit' : 'dmg'}:${encounterId}:${combatantId}`;
export const targetRefPrefixes = (encounterId) => [`hit:${encounterId}:`, `dmg:${encounterId}:`];

/** { kind: 'attack' | 'damage', encounterId, combatantId }, or null if the ref isn't a target (for this encounter). */
export function parseTargetRef(ref, encounterId = null) {
  const m = /^(hit|dmg):([A-Za-z0-9_-]+):([A-Za-z0-9_-]+)$/.exec(typeof ref === 'string' ? ref : '');
  if (!m || (encounterId && m[2] !== encounterId)) return null;
  return { kind: m[1] === 'hit' ? 'attack' : 'damage', encounterId: m[2], combatantId: m[3] };
}

/**
 * 5e: an attack hits if its total meets the AC. A natural 20 always hits
 * (a critical) and a natural 1 always misses, whatever the AC. Null when it
 * can't be told: a roll the viewer can't see, or no AC known.
 */
export function attackOutcome(roll, ac) {
  if (!roll || roll.hidden || roll.total == null) return null;
  if (roll.crit === 'success') return 'crit';
  if (roll.crit === 'failure') return 'fumble';
  if (ac == null || ac === '' || !Number.isFinite(Number(ac))) return null;
  return roll.total >= Number(ac) ? 'hit' : 'miss';
}

/**
 * Who made a targeted roll: the roller's own combatant (the one whose turn it
 * is, if they have several), or for a GM, whoever's turn it is (their
 * monster). Null if neither.
 */
export function attackerOf(roll, encounter, gms = []) {
  const list = encounter?.combatants || [];
  const mine = list.filter(c => c.ownerId && c.ownerId === roll?.rollerId);
  if (mine.length) return mine.find(c => c.id === encounter.turn) || mine[0];
  if (gms.includes(roll?.rollerId)) return list.find(c => c.id === encounter.turn) || null;
  return null;
}

