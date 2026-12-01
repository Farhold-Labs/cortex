/**
 * Saving throws (v2.177.0): a spell or a monster's effect that targets make a
 * save against. One `effect` table document holds what it is (ability, DC,
 * damage dice, what a success does) and who must save; the numbers are rolls,
 * by the server: the damage, `fx:<effect>:dmg`, and each target's save,
 * `fx:<effect>:<combatant>`. Whether each target passed, and what they take,
 * is worked out from those rolls on a GM's device, which alone holds monsters'
 * hit points, and applied there, once.
 */
import { averageOf } from './monster.js';
import { damageTypeOf } from './damage.js';

export const SAVE_ABILITIES = [['str', 'Strength'], ['dex', 'Dexterity'], ['con', 'Constitution'], ['int', 'Intelligence'], ['wis', 'Wisdom'], ['cha', 'Charisma']];
const ABILITY_BY_NAME = Object.fromEntries(SAVE_ABILITIES.map(([k, n]) => [n.toLowerCase(), k]));
export const abilityName = (key) => SAVE_ABILITIES.find(([k]) => k === key)?.[1] || String(key || '').toUpperCase();

export const effectRefPrefix = (effectId) => `fx:${effectId}:`;
export const effectDamageRef = (effectId) => `fx:${effectId}:dmg`;
export const effectSaveRef = (effectId, combatantId) => `fx:${effectId}:${combatantId}`;

/** { effectId, what: 'damage' | 'save', combatantId }, or null. */
export function parseEffectRef(ref) {
  const m = /^fx:(doc-[0-9a-f-]{36}):([A-Za-z0-9_-]+)$/.exec(typeof ref === 'string' ? ref : '');
  if (!m) return null;
  return m[2] === 'dmg' ? { effectId: m[1], what: 'damage', combatantId: null } : { effectId: m[1], what: 'save', combatantId: m[2] };
}

const normDice = (d) => String(d || '').replace(/\s+/g, '').toLowerCase();
const isDice = (d) => /^\d*d\d+([+-]\d*d?\d+)*$/i.test(d);

/**
 * A saving throw in a stat block's text, as the 2024 SRD writes it
 * ("Dexterity Saving Throw: DC 18, each creature in a … Line. Failure: 54
 * (12d8) Acid damage. Success: Half damage.") or the 2014 one ("… must make
 * a DC 18 Dexterity saving throw, taking 54 (12d8) acid damage on a failed
 * save, or half as much damage on a successful one."). { ability, dc, dice,
 * average, onSave: 'half' | 'none' }, dice and average null when the save
 * deals no damage (a condition only); null if there's no save.
 */
export function saveEffectOf(text) {
  const t = String(text || '');
  let m = /\b(Strength|Dexterity|Constitution|Intelligence|Wisdom|Charisma) Saving Throw:\s*DC\s*(\d+)/i.exec(t);
  let ability; let dc; let at;
  if (m) { ability = ABILITY_BY_NAME[m[1].toLowerCase()]; dc = Number(m[2]); at = m.index + m[0].length; }
  else {
    m = /\bDC\s*(\d+)\s+(Strength|Dexterity|Constitution|Intelligence|Wisdom|Charisma)\s+saving throw/i.exec(t);
    if (!m) return null;
    ability = ABILITY_BY_NAME[m[2].toLowerCase()]; dc = Number(m[1]); at = m.index + m[0].length;
  }
  const rest = t.slice(at);
  // The damage on a failure: 2024 "Failure: N (dice)", 2014 the first "N (dice) … damage" after the DC.
  const fail = /Failure:\s*(\d+)\s*\(\s*([0-9dD+\-\s]+?)\s*\)\s*([A-Za-z]+)\s+damage/i.exec(rest)
    || /(\d+)\s*\(\s*([0-9dD+\-\s]+?)\s*\)\s*([A-Za-z]+)\s+damage/i.exec(rest.split(/(?<=\.)\s+(?=[A-Z])/).slice(0, 2).join(' '));
  const dice = fail && isDice(normDice(fail[2])) ? normDice(fail[2]) : null;
  const half = /Success:\s*Half damage|half as much damage/i.test(rest);
  return { ability, dc, dice, average: dice ? (Number(fail[1]) || averageOf(dice)) : null, onSave: dice && half ? 'half' : 'none', damageType: dice ? damageTypeOf(fail[3]) : null };
}

/** What a spell's success does, from its SRD text: "half as much damage" → half. */
export const spellOnSave = (text) => (/half as much damage|half damage/i.test(String(text || '')) ? 'half' : 'none');

/** A monster's saving throw bonus: from its saves line ("DEX +5, WIS +3"), else its ability modifier. */
export function monsterSaveBonus(m, ability) {
  const name = abilityName(ability);
  const line = String(m?.saves || '');
  const hit = new RegExp(`\\b(?:${ability}|${name})\\s*([+-]\\s*\\d+)`, 'i').exec(line);
  if (hit) return Number(hit[1].replace(/\s+/g, ''));
  const score = Number(m?.abilities?.[ability]);
  return Number.isFinite(score) ? Math.floor((score - 10) / 2) : 0;
}

/** A blank effect, for the GM's own. */
export function blankEffect(encounterId) {
  return { schema: 1, encounterId, name: '', by: null, ability: 'dex', dc: 13, dice: '', damageType: '', onSave: 'half', targets: [], createdAt: new Date().toISOString() };
}

/** An effect checked and trimmed: what a device writes, and what one reading it trusts. */
export function cleanEffect(x) {
  const ability = SAVE_ABILITIES.some(([k]) => k === x?.ability) ? x.ability : 'dex';
  const dc = Math.max(1, Math.min(40, Math.floor(Number(x?.dc)) || 10));
  const dice = isDice(normDice(x?.dice)) ? normDice(x.dice).slice(0, 40) : '';
  return {
    schema: 1, encounterId: String(x?.encounterId || ''), name: String(x?.name || '').slice(0, 80), by: x?.by ? String(x.by).slice(0, 40) : null,
    ability, dc, dice, damageType: damageTypeOf(x?.damageType) || '', onSave: x?.onSave === 'none' ? 'none' : 'half',
    targets: [...new Set((Array.isArray(x?.targets) ? x.targets : []).map(String))].slice(0, 30),
    createdAt: x?.createdAt || new Date().toISOString(),
  };
}

/**
 * The outcome of an effect from its rolls (oldest first). A roll counts only
 * if the right person made it: the damage by whoever made the effect or a GM;
 * a save by the target's owner or a GM. The first that counts is the one
 * (a re-roll is ignored). 5e saves have no automatic success on a 20.
 *
 * { damage: { total, rollId } | null, targets: [{ id, save: { total, rollId, passed } | null, takes }] }
 * where `takes` is the damage that target takes (null until both are known;
 * 0 for a pass with onSave 'none', half rounded down for 'half').
 */
export function effectOutcome(effect, rolls, { ownerOf = () => null, gms = [], effectOwner = null } = {}) {
  const sorted = (rolls || []).slice().sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  const counts = (r, allowed) => r && !r.hidden && r.total != null && (gms.includes(r.rollerId) || (allowed && r.rollerId === allowed));
  let damage = null; const saves = {};
  for (const r of sorted) {
    const ref = parseEffectRef(r.ref);
    if (!ref) continue;
    if (ref.what === 'damage') { if (!damage && counts(r, effectOwner)) damage = { total: Number(r.total), rollId: r.id }; continue; }
    if (!saves[ref.combatantId] && counts(r, ownerOf(ref.combatantId))) {
      saves[ref.combatantId] = { total: Number(r.total), rollId: r.id, passed: Number(r.total) >= Number(effect.dc) };
    }
  }
  const hasDamage = !!effect.dice;
  return {
    damage,
    targets: (effect.targets || []).map(id => {
      const save = saves[id] || null;
      let takes = null;
      if (save && hasDamage && damage) takes = save.passed ? (effect.onSave === 'half' ? Math.floor(damage.total / 2) : 0) : damage.total;
      else if (save && !hasDamage) takes = 0;
      return { id, save, takes };
    }),
  };
}

/** The key an effect's damage to one target is recorded under in the GMs' half, so it's applied once. */
export const appliedKey = (effectId, combatantId) => `fx:${effectId}:${combatantId}`;
