/**
 * Monster stat blocks (v2.160.0): the GM's own, in the 2024 layout. Each
 * action can carry an attack bonus and damage dice, which become roll buttons.
 */
import { newId, mod } from './dnd5e2024.js';
import { damageTypeOf } from './damage.js';

export function blankMonster(name = '') {
  return {
    schema: 1, name, size: 'Medium', type: 'Humanoid', alignment: '',
    ac: 12, hp: 11, hpFormula: '2d8+2', speed: '30 ft.',
    abilities: { str: 10, dex: 10, con: 10, int: 10, wis: 10, cha: 10 },
    saves: '', skills: '', senses: 'Passive Perception 10', languages: '', cr: '1/4',
    traits: [], actions: [{ id: newId(), name: 'Attack', text: 'Melee Attack Roll', attack: 3, damage: '1d6+1' }],
    bonusActions: [], reactions: [], legendary: [],
  };
}

export const initiativeBonus = (m) => mod(m?.abilities?.dex ?? 10);

/** The average of dice notation like "2d8+2": what 5e prints beside a monster's hit dice. */
export function averageOf(formula) {
  const f = String(formula || '').replace(/\s+/g, '').toLowerCase();
  if (!/^[0-9d+-]+$/.test(f)) return null;
  let total = 0; let ok = false;
  for (const [, sign, n, sides, flat] of f.matchAll(/([+-]?)(?:(\d*)d(\d+)|(\d+))/g)) {
    const s = sign === '-' ? -1 : 1;
    if (sides) { total += s * (Number(n) || 1) * (Number(sides) + 1) / 2; ok = true; }
    else total += s * Number(flat);
  }
  return ok ? Math.max(1, Math.floor(total)) : null;
}

const normDice = (d) => String(d || '').replace(/\s+/g, '').toLowerCase();
const isDice = (d) => /^\d*d\d+([+-]\d*d?\d+)*$/i.test(d);

/**
 * The damage a hit does, read from the text as the stat block prints it
 * (v2.176.0): the first sentence after "Hit:", its first amount and every
 * "plus N (dice)" after it, except one that applies only on a condition
 * ("plus 2 (1d4) Slashing damage if the attack roll had Advantage"). An
 * alternative ("or 6 (1d8 + 2) … with two hands") and later sentences
 * (a save's damage) are not part of it. `all` is the dice with the
 * conditional extras included, which is how the SRD data's Damage field
 * was generated. Null when the text has no hit.
 */
export function hitDamage(text) {
  const t = String(text || '');
  const at = /Hit:\s*/.exec(t);
  if (!at) return null;
  const rest = t.slice(at.index + at[0].length);
  const sentence = rest.slice(0, (/\.(\s|$)/.exec(rest) || { index: rest.length }).index);
  if (!/^\d/.test(sentence)) return null; // "Hit: The target must make a … saving throw": a save, not a hit's damage
  const parts = [...sentence.matchAll(/(\d+)\s*\(\s*([0-9dD+\-\s]+?)\s*\)/g)];
  if (!parts.length) {
    const flat = /^(\d+)\b/.exec(sentence);
    return flat ? { dice: null, all: null, average: Number(flat[1]) || null, type: damageTypeOf(sentence.slice(flat[0].length, flat[0].length + 30)) } : null;
  }
  const dice = []; const all = []; let average = 0; let type = null;
  // "Hit: 1 Piercing damage plus 7 (3d4) Poison damage": a flat first amount.
  const flat = parts[0].index > 0 ? /^(\d+)\s+[a-z]+\s+damage\b/i.exec(sentence) : null;
  if (flat) { average += Number(flat[1]); type = damageTypeOf(flat[0]); }
  parts.forEach((p, i) => {
    if (i > 0 || flat) {
      const before = sentence.slice(i > 0 ? parts[i - 1].index + parts[i - 1][0].length : 0, p.index);
      if (!/\bplus\b/i.test(before)) return; // "or …": an alternative
    }
    const after = sentence.slice(p.index + p[0].length, parts[i + 1]?.index ?? sentence.length);
    const d = normDice(p[2]);
    if (!isDice(d)) return;
    all.push(d);
    if ((i > 0 || flat) && /^\s*[a-z]+\s+damage\s+if\b/i.test(after)) return; // only on a condition
    dice.push(d); average += Number(p[1]) || 0;
    if (!type) type = damageTypeOf(after.slice(0, 30)); // the first damage's type stands for the whole roll
  });
  if (!dice.length) return flat ? { dice: null, all: null, average, type } : null;
  const plusFlat = flat ? `+${flat[1]}` : '';
  return { dice: dice.join('+') + plusFlat, all: all.join('+') + plusFlat, average: average || null, type };
}

/**
 * An action's damage (v2.175.0): its dice and its usual amount, for the roll
 * button and for applying it straight to a target. The text wins when the
 * Damage field says the same thing or nothing (the SRD's Damage field adds
 * in conditional extras, v2.176.0); a Damage field of the GM's own wins
 * otherwise. { dice, average }, each null if there is none.
 */
export function actionDamage(a) {
  const own = normDice(a?.damage);
  const hit = hitDamage(a?.text);
  const ownOk = isDice(own);
  // The type (v2.178.0): the action's own, else the text's first.
  const type = damageTypeOf(a?.damageType) || hit?.type || null;
  if (hit && (!ownOk || own === hit.dice || own === hit.all)) return { dice: hit.dice, average: hit.average, type };
  if (ownOk) return { dice: own, average: averageOf(own), type };
  return { dice: null, average: null, type };
}

/** A copy of an SRD stat block for the GM's library: theirs to change, each action with an id. */
export function srdCopy(m) {
  const { id: _srdId, ...copy } = JSON.parse(JSON.stringify(m || {}));
  for (const [key] of SECTIONS) copy[key] = (copy[key] || []).map(a => ({ id: newId(), ...a }));
  return { ...blankMonster(), ...copy, schema: 1 };
}

export const SECTIONS = [['traits', 'Traits'], ['actions', 'Actions'], ['bonusActions', 'Bonus actions'], ['reactions', 'Reactions'], ['legendary', 'Legendary actions']];
