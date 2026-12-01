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
import { newId, derive, d20Roll, isDnd5e } from './dnd5e2024.js';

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

// A damage roll can carry its type (v2.178.0): `dmg:<encounter>:<combatant>:fire`.
export const targetRef = (kind, encounterId, combatantId, damageType = null) => `${kind === 'attack' ? 'hit' : 'dmg'}:${encounterId}:${combatantId}${kind !== 'attack' && /^[a-z]{3,12}$/.test(damageType || '') ? `:${damageType}` : ''}`;
export const targetRefPrefixes = (encounterId) => [`hit:${encounterId}:`, `dmg:${encounterId}:`];

/** { kind: 'attack' | 'damage', encounterId, combatantId }, or null if the ref isn't a target (for this encounter). */
export function parseTargetRef(ref, encounterId = null) {
  const m = /^(hit|dmg):([A-Za-z0-9_-]+):([A-Za-z0-9_-]+)(?::([a-z]{3,12}))?$/.exec(typeof ref === 'string' ? ref : '');
  if (!m || (encounterId && m[2] !== encounterId)) return null;
  return { kind: m[1] === 'hit' ? 'attack' : 'damage', encounterId: m[2], combatantId: m[3], damageType: m[1] === 'dmg' ? (m[4] || null) : null };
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


// ---- Initiative from anywhere (v2.173.0) ----

/**
 * The combatant a player's initiative roll is for: theirs, in the running
 * encounter, not rolled yet (for that sheet, if one is named). Null if none.
 */
export function unrolledFor(encounter, userId, sheetId = null) {
  if (!encounter?.active || !userId) return null;
  return (encounter.combatants || []).find(c => c.ownerId === userId && c.initiative == null
    && (!sheetId || !c.sheetId || c.sheetId === sheetId)) || null;
}

/** The dice for a combatant's initiative: from their sheet when it's a 5e one, else their bonus. */
export function initiativeExpression(c, sheet) {
  if (sheet && isDnd5e(sheet.system)) { const d = derive(sheet); return d20Roll(d.initiative, d); }
  const b = Number(c?.initBonus) || 0;
  return `1d20${b ? (b > 0 ? `+${b}` : b) : ''}`;
}

// ---- Rewards (v2.173.0) ----

/** 5e experience points for a monster of a Challenge Rating (both editions). */
const XP_BY_CR = {
  0: 10, '1/8': 25, '1/4': 50, '1/2': 100, 1: 200, 2: 450, 3: 700, 4: 1100, 5: 1800, 6: 2300, 7: 2900, 8: 3900,
  9: 5000, 10: 5900, 11: 7200, 12: 8400, 13: 10000, 14: 11500, 15: 13000, 16: 15000, 17: 18000, 18: 20000,
  19: 22000, 20: 25000, 21: 33000, 22: 41000, 23: 50000, 24: 62000, 25: 75000, 26: 90000, 27: 105000,
  28: 120000, 29: 135000, 30: 155000,
};
export function xpForCr(cr) {
  const k = String(cr ?? '').trim().replace(/^0\.125$/, '1/8').replace(/^0\.25$/, '1/4').replace(/^0\.5$/, '1/2');
  return XP_BY_CR[k] ?? XP_BY_CR[Number(k)] ?? 0;
}

/** The experience needed for each level, 1 to 20 (both editions). */
export const XP_FOR_LEVEL = [0, 0, 300, 900, 2700, 6500, 14000, 23000, 34000, 48000, 64000, 85000, 100000, 120000, 140000, 165000, 195000, 225000, 265000, 305000, 355000];
/** The level someone with this much experience has reached. */
export function levelForXp(xp) {
  const n = Number(xp) || 0; let level = 1;
  for (let l = 2; l <= 20; l++) if (n >= XP_FOR_LEVEL[l]) level = l;
  return level;
}

/**
 * The experience the monsters beaten in an encounter are worth: those Down,
 * shown or hidden. `blockOf(monsterId)` gives a stat block (for its CR).
 * Returns { total, from: [{ id, name, xp }] }.
 */
export function encounterXp(e, g, blockOf) {
  const all = [...(e?.combatants || []), ...((g?.hidden) || [])];
  const from = all.filter(c => c.kind === 'monster' && c.status === 'down')
    .map(c => ({ id: c.id, name: c.name, xp: xpForCr(blockOf(c.monsterId)?.cr) }));
  return { total: from.reduce((n, x) => n + x.xp, 0), from };
}

/** Each one's share: whole points, the rest dropped (as the rules do). */
export const xpShare = (total, people) => (people > 0 ? Math.floor((Number(total) || 0) / people) : 0);

// ---- Loot (v2.173.0) ----
//
// A pile of loot is a table document (kind `loot`) the whole table reads: a
// body's, or the encounter's spoils. The GM fills it; anyone at the table may
// take from it, which writes the pile (version-checked, so two people can't
// take the same thing) and then their own sheet.

export const COINS = ['cp', 'sp', 'ep', 'gp', 'pp'];

export function blankLoot({ encounterId = null, combatantId = null, name = '' } = {}) {
  return { schema: 1, encounterId, combatantId, name: name || 'Loot', items: [], taken: [] };
}

/** An item in a pile: a thing, or coins (`coin` one of COINS). */
export function lootItem({ name, qty = 1, coin = null, notes = '' }) {
  const isCoin = COINS.includes(coin);
  return { id: newId(), name: isCoin ? coin : String(name || '').slice(0, 80), qty: Math.max(1, Math.floor(Number(qty) || 1)), coin: isCoin ? coin : null, notes: String(notes || '').slice(0, 200) };
}

/**
 * Take `qty` of an item from a pile, in place; records who. Returns what was
 * taken ({ name, qty, coin, notes }), or null if it's gone (someone was first).
 */
export function takeFromLoot(pile, itemId, qty, who) {
  const it = (pile.items || []).find(x => x.id === itemId);
  if (!it) return null;
  const n = Math.max(1, Math.min(it.qty, Math.floor(Number(qty) || it.qty)));
  it.qty -= n;
  if (it.qty <= 0) pile.items = pile.items.filter(x => x.id !== itemId);
  pile.taken = [...(pile.taken || []), { name: it.name, coin: it.coin || null, qty: n, ...who, at: new Date().toISOString() }].slice(-50);
  return { name: it.name, qty: n, coin: it.coin || null, notes: it.notes || '' };
}

/** Put something taken into a sheet, in place: coins to its purse, a thing to its inventory. */
export function addToSheet(sheet, got) {
  if (got.coin) {
    sheet.currency = { ...(sheet.currency || {}), [got.coin]: (Number(sheet.currency?.[got.coin]) || 0) + got.qty };
    return;
  }
  const same = (sheet.inventory || []).find(it => !it.srd && String(it.name).toLowerCase() === String(got.name).toLowerCase());
  if (same) { same.qty = (Number(same.qty) || 0) + got.qty; return; }
  sheet.inventory = [...(sheet.inventory || []), { id: newId(), name: got.name, qty: got.qty, weight: 0, equipped: false, notes: got.notes || '' }];
}
