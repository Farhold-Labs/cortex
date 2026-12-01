/**
 * Damage types and defenses (v2.178.0): resistance halves damage of a type
 * (rounded down), vulnerability doubles it, immunity makes it nothing. When a
 * creature has both resistance and vulnerability to it, resistance applies
 * first, then vulnerability (5e, both editions). One instance of each counts.
 *
 * A monster's defenses are its stat block's `defenses` line, as the SRD
 * writes it ("Resistances: cold, bludgeoning, piercing, and slashing from
 * nonmagical weapons; Immunities: fire, poison; Condition immunities: …").
 * A character's are on their sheet: `defenses: { resist, vulnerable, immune }`,
 * lists of types.
 */
export const DAMAGE_TYPES = ['acid', 'bludgeoning', 'cold', 'fire', 'force', 'lightning', 'necrotic', 'piercing', 'poison', 'psychic', 'radiant', 'slashing', 'thunder'];
const TYPE_RE = new RegExp(`\\b(${DAMAGE_TYPES.join('|')})\\b`, 'gi');

/** A damage type from free text ("Slashing", "fire damage"), or null. */
export function damageTypeOf(text) {
  const m = new RegExp(`\\b(${DAMAGE_TYPES.join('|')})\\b`, 'i').exec(String(text || ''));
  return m ? m[1].toLowerCase() : null;
}

const SECTION_KEYS = [['vulnerab', 'vulnerable'], ['resist', 'resist'], ['immun', 'immune']];

/**
 * A stat block's defenses line → { resist, vulnerable, immune }, each an
 * object of type → qualifier ('' or, for the 2014 SRD's "bludgeoning,
 * piercing, and slashing from nonmagical weapons", 'nonmagical'). Condition
 * immunities aren't damage and are left out.
 */
export function parseDefenses(text) {
  const out = { resist: {}, vulnerable: {}, immune: {} };
  for (const part of String(text || '').split(/;|\n/)) {
    const m = /^\s*([A-Za-z ]+?)\s*:\s*(.*)$/.exec(part);
    if (!m || /condition/i.test(m[1])) continue;
    const key = SECTION_KEYS.find(([k]) => m[1].toLowerCase().includes(k))?.[1];
    if (!key) continue;
    const body = m[2];
    // Everything from "from nonmagical…" (or "that aren't silvered/adamantine") back to the
    // previous comma-separated plain type is qualified; types before it aren't.
    const q = /\bfrom\s+(non-?magical|magical)[^;]*/i.exec(body);
    const qualifier = q ? (/non/i.test(q[1]) ? 'nonmagical' : 'magical') : '';
    const qualifiedFrom = q ? body.slice(0, q.index).search(/\b(bludgeoning|piercing|slashing)\b/i) : -1;
    for (const t of body.matchAll(TYPE_RE)) {
      const type = t[1].toLowerCase();
      const qualified = q && qualifiedFrom >= 0 && t.index >= qualifiedFrom && t.index < q.index && ['bludgeoning', 'piercing', 'slashing'].includes(type);
      out[key][type] = qualified ? qualifier : (out[key][type] ?? '');
    }
  }
  return out;
}

/** A character sheet's defenses in the same shape. */
export function sheetDefenses(sheet) {
  const d = sheet?.defenses || {};
  const pick = (list) => Object.fromEntries((Array.isArray(list) ? list : []).map(x => String(x).toLowerCase()).filter(x => DAMAGE_TYPES.includes(x)).map(x => [x, '']));
  return { resist: pick(d.resist), vulnerable: pick(d.vulnerable), immune: pick(d.immune) };
}

/** Which defense applies to a type: 'immune', 'resist', 'vulnerable', 'both' (resist then vulnerable), or null; and any qualifier. */
export function defenseFor(defenses, type) {
  const t = String(type || '').toLowerCase();
  if (!defenses || !DAMAGE_TYPES.includes(t)) return { rule: null, qualifier: '' };
  if (t in defenses.immune) return { rule: 'immune', qualifier: defenses.immune[t] };
  const r = t in defenses.resist; const v = t in defenses.vulnerable;
  if (r && v) return { rule: 'both', qualifier: defenses.resist[t] || defenses.vulnerable[t] };
  if (r) return { rule: 'resist', qualifier: defenses.resist[t] };
  if (v) return { rule: 'vulnerable', qualifier: defenses.vulnerable[t] };
  return { rule: null, qualifier: '' };
}

/** An amount of damage after a rule: null/'normal' as is, 'resist' halved down, 'vulnerable' doubled, 'both' halved then doubled, 'immune' none. */
export function applyRule(amount, rule) {
  const n = Math.max(0, Math.floor(Number(amount) || 0));
  if (rule === 'immune') return 0;
  if (rule === 'resist') return Math.floor(n / 2);
  if (rule === 'vulnerable') return n * 2;
  if (rule === 'both') return Math.floor(n / 2) * 2;
  return n;
}

/** Short words for a rule, for the GM's screen. */
export const RULE_WORDS = { immune: 'immune', resist: 'resists', vulnerable: 'vulnerable', both: 'resists and vulnerable' };
export const RULE_CHOICES = [['normal', '×1'], ['resist', '½'], ['vulnerable', '×2'], ['immune', '0']];
