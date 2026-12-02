import React, { useCallback, useEffect, useRef, useState } from 'react';
import { derive, isDnd5e, applyHp, signed, d20Roll } from '../../ttrpg/dnd5e2024.js';
import {
  SAVE_ABILITIES, SAVE_CONDITIONS, abilityName, cleanEffect, effectOutcome, effectRefPrefix, effectDamageRef, effectSaveRef,
  parseEffectRef, monsterSaveBonus, appliedKey, autoFailWhy, saveMode, saveDice,
} from '../../ttrpg/saves.js';
import { listTableDocs, createTableDoc, deleteTableDoc, onTableDocUpdated, onTableRoll } from '../../utils/tableDocs.js';
import { updateSheet } from '../../utils/sheets.js';
import { DAMAGE_TYPES, defenseFor, applyRule, RULE_WORDS, RULE_CHOICES } from '../../ttrpg/damage.js';
import { plainText } from '../../utils/plainText.js';
import { btn, rollBtn, labelStyle, inputStyle, box } from './sheetUi.jsx';

/**
 * Saving throws (v2.177.0, rules in ttrpg/saves.js). A spell or a monster's
 * effect becomes an `effect` document for the table: who must save, against
 * what. The damage and the saves are rolls; the GM's device reads them,
 * shows who passed, and applies the damage, once each.
 */

const small = { ...btn(), minHeight: '28px', padding: '2px 8px' };

/**
 * Damage against a target's defenses (v2.178.0): the rule its defenses give
 * for the type, which the GM can change (a magic weapon against "nonmagical"
 * resistance, a type the stat block doesn't know). { rule, why, amount }.
 */
export function adjusted(amount, type, defenses, override) {
  const found = defenseFor(defenses, type);
  const rule = override ?? found.rule;
  const why = override != null && override !== found.rule
    ? 'set by you'
    : found.rule ? `${RULE_WORDS[found.rule]} ${type}${found.qualifier ? ` (${found.qualifier})` : ''}` : '';
  return { rule: rule || 'normal', why, amount: applyRule(amount, rule) };
}

/** ×1 ½ ×2 0, for one damage roll or one target. */
export function RuleSelect({ value, onChange, label }) {
  return (
    <select aria-label={label || 'Damage multiplier'} value={value === 'both' ? 'both' : value || 'normal'} onChange={(ev) => onChange(ev.target.value)}
      style={{ ...inputStyle, width: 'auto', padding: '2px 4px', fontSize: '0.75rem' }}>
      {RULE_CHOICES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
      {value === 'both' && <option value="both">½×2</option>}
    </select>
  );
}

/** Normal, advantage or disadvantage on one save (v2.179.0). */
function ModeSelect({ value, onChange, label }) {
  return (
    <select aria-label={label} value={value} onChange={(ev) => onChange(ev.target.value)}
      style={{ ...inputStyle, width: 'auto', padding: '2px 4px', fontSize: '0.75rem' }}>
      <option value="normal">—</option>
      <option value="adv">Adv</option>
      <option value="dis">Dis</option>
    </select>
  );
}

/** A character's conditions and 2014 Exhaustion, from their sheet; a monster's from the encounter. */
function saveContext(c, sheet, block) {
  return {
    conditions: sheet ? sheet.conditions || [] : c?.conditions || [],
    exhaustion2014: sheet?.system === 'dnd5e-2014' ? Number(sheet.exhaustion) || 0 : 0,
    traits: block?.traits || [],
  };
}

/** A save's dice for a character (their bonus less 2024 Exhaustion) or a monster. */
function saveExpression(sheet, bonus, mode) {
  return sheet ? d20Roll(bonus || 0, derive(sheet), mode) : saveDice(bonus || 0, mode);
}

/** The running encounter's effects, newest first, with their rolls. */
export function useEffects({ fetchAPI, e2ee, wave, encounterId }) {
  const [effects, setEffects] = useState([]);
  const [rolls, setRolls] = useState({});
  const e2eeRef = useRef(e2ee); e2eeRef.current = e2ee;
  const idsRef = useRef([]);
  const loadRolls = useCallback(async (ids) => {
    const lists = await Promise.all(ids.map(id => fetchAPI(`/waves/${encodeURIComponent(wave.id)}/rolls?ref=${encodeURIComponent(effectRefPrefix(id))}&limit=60`)
      .then(r => [id, r.rolls || []]).catch(() => [id, null])));
    setRolls(prev => { const next = { ...prev }; for (const [id, list] of lists) if (list) next[id] = list; return next; });
  }, [fetchAPI, wave.id]);
  const load = useCallback(async () => {
    if (!encounterId || !wave?.id) { setEffects([]); return; }
    try {
      const docs = await listTableDocs(fetchAPI, e2eeRef.current, wave.id, 'effect');
      const mine = docs.filter(d => d.body && d.body.encounterId === encounterId)
        .map(d => ({ id: d.id, ownerId: d.ownerId, canEdit: d.canEdit, data: cleanEffect(d.body) }))
        .sort((a, b) => String(b.data.createdAt).localeCompare(String(a.data.createdAt)));
      setEffects(mine);
      idsRef.current = mine.map(x => x.id);
      await loadRolls(idsRef.current);
    } catch { /* kept */ }
  }, [fetchAPI, wave?.id, encounterId, loadRolls, e2ee?.isUnlocked]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { load(); }, [load]);
  useEffect(() => onTableDocUpdated(({ waveId, kind }) => { if (waveId === wave?.id && kind === 'effect') load(); }), [wave?.id, load]);
  useEffect(() => onTableRoll(({ waveId, ref }) => {
    const p = waveId === wave?.id && parseEffectRef(ref);
    if (p && idsRef.current.includes(p.effectId)) loadRolls([p.effectId]);
  }), [wave?.id, loadRolls]);
  return { effects, rolls, reload: load };
}

/** Make an effect, then roll its damage (if any) with its ref. */
export async function startEffect({ fetchAPI, e2ee, wave, data, rollDamage }) {
  const body = cleanEffect(data);
  const doc = await createTableDoc(fetchAPI, e2ee, wave, { kind: 'effect', data: body });
  if (body.dice && rollDamage) await rollDamage(body.dice, `${body.name || 'Effect'}: damage`, effectDamageRef(doc.id));
  return doc;
}

/** Tick who must save. */
export function TargetChooser({ list, value, onChange }) {
  const set = new Set(value);
  const toggle = (id) => onChange(set.has(id) ? value.filter(x => x !== id) : [...value, id]);
  const some = (pred) => onChange([...new Set([...value, ...list.filter(pred).map(c => c.id)])]);
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
      <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
        <button type="button" onClick={() => some(c => c.kind === 'monster')} style={small}>+ All monsters</button>
        <button type="button" onClick={() => some(c => c.kind === 'pc')} style={small}>+ All characters</button>
        {value.length > 0 && <button type="button" onClick={() => onChange([])} style={small}>None</button>}
      </div>
      <div style={{ display: 'flex', gap: '4px 12px', flexWrap: 'wrap' }}>
        {list.map(c => (
          <label key={c.id} style={{ display: 'flex', gap: '4px', alignItems: 'center' }}>
            <input type="checkbox" checked={set.has(c.id)} onChange={() => toggle(c.id)} aria-label={`Must save: ${plainText(c.name || '')}`} />
            {plainText(c.name || '')}{c.status === 'down' ? ' (Down)' : ''}{c.hidden ? ' (hidden)' : ''}
          </label>
        ))}
      </div>
    </div>
  );
}

/** What the effect is and who must save; filled in from a spell or a stat block, or by hand. */
export function EffectForm({ initial, combatants, onCreate, onCancel }) {
  const [x, setX] = useState(() => cleanEffect(initial));
  const [busy, setBusy] = useState(false);
  const set = (k, v) => setX(prev => ({ ...prev, [k]: v }));
  const go = async () => {
    setBusy(true);
    try { await onCreate(cleanEffect(x)); } finally { setBusy(false); }
  };
  return (
    <div style={{ ...box, display: 'flex', flexDirection: 'column', gap: '8px', borderColor: 'var(--accent-amber)' }} data-effect-form>
      <div style={{ ...labelStyle, margin: 0 }}>🛡 SAVING THROW</div>
      <input aria-label="What it is" value={x.name} placeholder="Fireball, Acid Breath…" onChange={(ev) => set('name', ev.target.value.slice(0, 80))} style={inputStyle} />
      <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
        <label style={{ display: 'flex', gap: '4px', alignItems: 'center' }}>DC
          <input aria-label="DC" inputMode="numeric" value={x.dc} onChange={(ev) => set('dc', ev.target.value.replace(/[^0-9]/g, '').slice(0, 2))} style={{ ...inputStyle, width: '3em' }} /></label>
        <select aria-label="Saving throw" value={x.ability} onChange={(ev) => set('ability', ev.target.value)} style={{ ...inputStyle, width: 'auto' }}>
          {SAVE_ABILITIES.map(([k, n]) => <option key={k} value={k}>{n}</option>)}
        </select>
        <input aria-label="Damage dice" value={x.dice} placeholder="damage, e.g. 8d6" onChange={(ev) => set('dice', ev.target.value.replace(/[^0-9dD+\-]/g, '').slice(0, 30))} style={{ ...inputStyle, width: '8em' }} />
        <select aria-label="Damage type" value={x.damageType || ''} onChange={(ev) => set('damageType', ev.target.value)} style={{ ...inputStyle, width: 'auto' }}>
          <option value="">type?</option>
          {DAMAGE_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
        </select>
        <select aria-label="On a success" value={x.onSave} onChange={(ev) => set('onSave', ev.target.value)} style={{ ...inputStyle, width: 'auto' }}>
          <option value="half">Half damage on a success</option>
          <option value="none">Nothing on a success</option>
        </select>
        <select aria-label="Condition on a failure" value={x.condition || ''} onChange={(ev) => set('condition', ev.target.value)} style={{ ...inputStyle, width: 'auto' }}>
          <option value="">No condition on a failure</option>
          {SAVE_CONDITIONS.map(c => <option key={c} value={c}>{c} on a failure</option>)}
        </select>
        <label style={{ display: 'flex', gap: '4px', alignItems: 'center' }} title="Magic Resistance and the like give advantage against it">
          <input type="checkbox" checked={!!x.magical} onChange={(ev) => set('magical', ev.target.checked)} />A spell or magic
        </label>
      </div>
      <TargetChooser list={combatants} value={x.targets} onChange={(t) => set('targets', t)} />
      <div style={{ display: 'flex', gap: '6px' }}>
        <button type="button" disabled={busy || !x.targets.length} onClick={go} style={btn(true)}>{x.dice ? `Roll ${x.dice} and ask for saves` : 'Ask for saves'}</button>
        <button type="button" onClick={onCancel} style={btn()}>Cancel</button>
      </div>
    </div>
  );
}

/**
 * The effects in an encounter, for everyone: each target's save as it comes
 * in. A player rolls for their own characters; a GM rolls for monsters (in
 * secret) or anyone, and applies the damage.
 */
export function SaveEffects({ effects, rolls, all, me, isGm, gms, sheets, monsters, g, stat, setHp, nowGm, editCombatant, fetchAPI, e2ee, wave, roll, rollQuiet, gmRollVisibility, showToast, onShare, defensesOf }) {
  const [busy, setBusy] = useState(null);
  const [choice, setChoice] = useState({}); // the GM's ×1 ½ ×2 0, by effect and target
  const [modes, setModes] = useState({}); // advantage or disadvantage chosen by hand, by effect and target
  if (!effects.length) return null;
  const byId = Object.fromEntries(all.map(c => [c.id, c]));
  const nameOf = (id) => plainText(byId[id]?.name || '') || 'someone gone';
  const applied = new Set(g?.applied || []);
  const sheetOf = (c) => (c?.sheetId && sheets[c.sheetId]?.data && isDnd5e(sheets[c.sheetId].data.system) ? sheets[c.sheetId].data : null);
  const blockOf = (c) => (c?.monsterId ? monsters?.find(m => m.id === c.monsterId)?.body : null);
  const bonusFor = (c, ability) => {
    const sh = sheetOf(c);
    if (sh) return derive(sh).saves[ability] || 0;
    const m = blockOf(c);
    return m ? monsterSaveBonus(m, ability) : null;
  };
  const ctxOf = (c) => saveContext(c, sheetOf(c), blockOf(c));
  const autoFail = (fx) => (id) => (byId[id] ? autoFailWhy(ctxOf(byId[id]).conditions, fx.data.ability) : null);
  // Advantage or disadvantage (v2.179.0): what the rules give, unless chosen by hand.
  const modeFor = (fx, c) => {
    const found = saveMode(fx.data, ctxOf(c));
    const set = modes[`${fx.id}:${c.id}`];
    return set && set !== found.mode ? { mode: set, why: 'set by hand' } : found;
  };
  const rollSave = async (fx, c, secret) => {
    const b = bonusFor(c, fx.data.ability);
    const expression = saveExpression(sheetOf(c), b, modeFor(fx, c).mode);
    const ref = effectSaveRef(fx.id, c.id);
    setBusy(`${fx.id}:${c.id}`);
    try {
      if (secret) await rollQuiet({ expression, visibility: 'gm_secret', ref });
      else {
        const m = modeFor(fx, c).mode;
        await roll({ expression, label: `${plainText(c.name || '')}: ${abilityName(fx.data.ability)} save${m === 'adv' ? ' with advantage' : m === 'dis' ? ' with disadvantage' : ''} vs ${fx.data.name || 'an effect'}`, visibility: 'public', ref });
      }
    } finally { setBusy(null); }
  };
  // What a target takes after their defenses (v2.178.0).
  const finalFor = (fx, t) => (t.takes == null ? null : isGm && defensesOf
    ? adjusted(t.takes, fx.data.damageType, defensesOf(byId[t.id]), choice[`${fx.id}:${t.id}`])
    : { rule: 'normal', why: '', amount: t.takes });
  // The condition a failed save gives (v2.179.0), if the target hasn't it already.
  const conditionFor = (fx, t) => {
    const cond = fx.data.condition;
    if (!cond || !t.save || t.save.passed || !byId[t.id]) return null;
    return ctxOf(byId[t.id]).conditions.includes(cond) ? null : cond;
  };
  const canApply = (fx, t) => {
    const c = byId[t.id];
    if (!c || applied.has(appliedKey(fx.id, t.id))) return false;
    const dmg = fx.data.dice ? finalFor(fx, t)?.amount || 0 : 0;
    const cond = conditionFor(fx, t);
    if (dmg > 0 && (stat(c.id) || c.sheetId)) return true;
    return !!cond && (c.kind === 'pc' ? !!c.sheetId : !!editCombatant);
  };
  const applyOne = async (fx, t) => {
    const c = byId[t.id];
    if (!c || !canApply(fx, t)) return;
    const key = appliedKey(fx.id, c.id);
    const amount = fx.data.dice ? finalFor(fx, t)?.amount || 0 : 0;
    const cond = conditionFor(fx, t);
    if (c.kind === 'pc' && c.sheetId && (cond || (amount > 0 && !stat(c.id)))) {
      await updateSheet(fetchAPI, e2ee, wave, c.sheetId, (sh) => {
        if (amount > 0 && !stat(c.id)) applyHp(sh, -amount);
        if (cond) sh.conditions = [...new Set([...(sh.conditions || []), cond])];
      });
      if (amount > 0 && stat(c.id)) setHp(c, -amount);
    } else {
      if (amount > 0 && stat(c.id)) setHp(c, -amount);
      if (cond && editCombatant) editCombatant(c, (y) => { y.conditions = [...new Set([...(y.conditions || []), cond])]; });
    }
    nowGm(d => { d.applied = [...(d.applied || []), key].slice(-200); });
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }} aria-label="Saving throws">
      {effects.map(fx => {
        const out = effectOutcome(fx.data, rolls[fx.id] || [], { ownerOf: (id) => byId[id]?.ownerId || null, gms, effectOwner: fx.ownerId, autoFail: autoFail(fx) });
        const mayRollDamage = (isGm || fx.ownerId === me) && fx.data.dice && !out.damage;
        const pendingMonsters = isGm ? out.targets.filter(t => !t.save && byId[t.id] && byId[t.id].kind !== 'pc' && bonusFor(byId[t.id], fx.data.ability) != null) : [];
        const toApply = isGm ? out.targets.filter(t => canApply(fx, t)) : [];
        const what = `DC ${fx.data.dc} ${abilityName(fx.data.ability)}${fx.data.dice ? `, ${fx.data.dice}${fx.data.damageType ? ` ${fx.data.damageType}` : ''}${fx.data.onSave === 'half' ? ', half on a success' : ''}` : ''}${fx.data.condition ? `, ${fx.data.condition} on a failure` : ''}`;
        return (
          <div key={fx.id} style={{ ...box, display: 'flex', flexDirection: 'column', gap: '6px', borderColor: 'var(--accent-amber)' }} data-effect={fx.id}>
            <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
              <span style={{ flex: 1, minWidth: '10em' }}>🛡 <strong style={{ color: 'var(--accent-amber)' }}>{plainText(fx.data.name || '') || 'Saving throw'}</strong> <span style={{ color: 'var(--text-dim)' }}>· {what}</span></span>
              {out.damage && <span>damage <strong>{out.damage.total}</strong></span>}
              {mayRollDamage && (
                <button type="button" onClick={() => roll({ expression: fx.data.dice, label: `${fx.data.name || 'Effect'}: damage`, visibility: isGm ? gmRollVisibility : 'public', ref: effectDamageRef(fx.id) })} style={rollBtn}>Roll {fx.data.dice}</button>
              )}
            </div>
            {out.targets.map(t => {
              const c = byId[t.id];
              const mine = c && c.ownerId && c.ownerId === me;
              const done = applied.has(appliedKey(fx.id, t.id));
              const f = finalFor(fx, t);
              const bonus = c ? bonusFor(c, fx.data.ability) : null;
              const mode = c && !t.save && (mine || isGm) ? modeFor(fx, c) : null;
              const cond = isGm && !done ? conditionFor(fx, t) : null;
              const expr = t.save?.rollId ? (rolls[fx.id] || []).find(r => r.id === t.save.rollId)?.expression : null;
              return (
                <div key={t.id} style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }} data-save-row={nameOf(t.id)}>
                  <span style={{ flex: 1, minWidth: '8em' }}>{nameOf(t.id)}</span>
                  {t.save ? (
                    <>
                      {t.save.auto ? <span style={{ color: 'var(--text-dim)', fontSize: '0.72rem' }}>{t.save.auto}: fails automatically</span>
                        : <span><strong>{t.save.total}</strong>{expr && /k[hl]1/.test(expr) ? <span style={{ color: 'var(--text-dim)', fontSize: '0.72rem' }}> {/kh1/.test(expr) ? 'adv' : 'dis'}</span> : null}</span>}
                      <span style={{ color: t.save.passed ? 'var(--accent-green)' : 'var(--accent-orange)', fontWeight: 700 }}>{t.save.passed ? 'SAVED' : 'FAILED'}</span>
                    </>
                  ) : c && (mine || isGm) ? (
                    <>
                      <ModeSelect value={mode.mode} label={`Advantage on ${nameOf(t.id)}'s save`}
                        onChange={(v) => setModes(ms => ({ ...ms, [`${fx.id}:${t.id}`]: v }))} />
                      {mode.why && <span style={{ color: 'var(--accent-purple)', fontSize: '0.72rem' }}>{mode.why}</span>}
                      <button type="button" disabled={busy === `${fx.id}:${t.id}`} onClick={() => rollSave(fx, c, isGm && c.kind !== 'pc')} style={rollBtn}>
                        Roll {fx.data.ability.toUpperCase()} save{bonus != null ? ` ${signed(bonus || 0)}` : ''}
                      </button>
                    </>
                  ) : (
                    // A monster's save is the GM's, often in secret: players learn it when the GM says.
                    <span style={{ color: 'var(--text-dim)', fontSize: '0.72rem' }}>{c && c.kind === 'pc' ? 'waiting for their save' : 'the GM rolls this one'}</span>
                  )}
                  {f && fx.data.dice && (
                    <span style={{ color: 'var(--text-secondary)' }}>
                      takes {f.amount}{f.amount !== t.takes ? <span style={{ color: 'var(--text-dim)' }}> (of {t.takes})</span> : ''}{f.why ? <span style={{ color: 'var(--accent-purple)' }}> · {f.why}</span> : ''}
                    </span>
                  )}
                  {isGm && f && fx.data.dice && t.takes > 0 && !done && (
                    <RuleSelect value={choice[`${fx.id}:${t.id}`] ?? f.rule} label={`Damage multiplier for ${nameOf(t.id)}`}
                      onChange={(v) => setChoice(cs => ({ ...cs, [`${fx.id}:${t.id}`]: v }))} />
                  )}
                  {cond && <span style={{ color: 'var(--accent-orange)', fontSize: '0.72rem' }}>→ {cond}</span>}
                  {isGm && (done ? (f?.amount > 0 || (fx.data.condition && t.save && !t.save.passed)) && <span style={{ color: 'var(--text-dim)' }}>✓ applied</span>
                    : canApply(fx, t) && <button type="button" onClick={() => applyOne(fx, t).catch(err => showToast?.(err.message || 'Could not apply it', 'error'))} style={{ ...small, color: 'var(--accent-orange)' }}>Apply</button>)}
                </div>
              );
            })}
            {(isGm || fx.ownerId === me) && (
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                {pendingMonsters.length > 0 && <button type="button" onClick={async () => { for (const t of pendingMonsters) await rollSave(fx, byId[t.id], true); }} style={small}>Roll for the monsters ({pendingMonsters.length})</button>}
                {toApply.length > 1 && <button type="button" onClick={async () => { try { for (const t of toApply) await applyOne(fx, t); } catch (err) { showToast?.(err.message || 'Could not apply it', 'error'); } }} style={{ ...small, color: 'var(--accent-orange)' }}>Apply all ({toApply.length})</button>}
                {isGm && onShare && out.targets.some(t => t.save) && (
                  <button type="button" onClick={() => onShare(`🛡 ${plainText(fx.data.name || 'Saving throw')}: ${out.targets.filter(t => t.save).map(t => `${nameOf(t.id)} ${t.save.passed ? 'saved' : `failed${fx.data.condition ? ` (${fx.data.condition})` : ''}`}`).join(', ')}.`)} style={small}>Say</button>
                )}
                <button type="button" onClick={async () => { try { await deleteTableDoc(fetchAPI, wave.id, fx.id); } catch (err) { showToast?.(err.message || 'Could not remove it', 'error'); } }} style={{ ...small, color: 'var(--text-dim)' }}>Done</button>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

/**
 * A player's own saves still to make, shown where they are (the sheet, the
 * map): "🛡 Fireball: Dexterity save, DC 15 · Roll +3".
 */
export function PendingSaves({ effects, rolls, combatants, me, gms, sheetFor, roll, only }) {
  const [modes, setModes] = useState({});
  const byId = Object.fromEntries((combatants || []).map(c => [c.id, c]));
  const sheet5e = (c) => { const sh = sheetFor(c); return sh && isDnd5e(sh.system) ? sh : null; };
  const due = [];
  for (const fx of effects || []) {
    const autoFail = (id) => (byId[id] ? autoFailWhy(saveContext(byId[id], sheet5e(byId[id]), null).conditions, fx.data.ability) : null);
    const out = effectOutcome(fx.data, rolls[fx.id] || [], { ownerOf: (id) => byId[id]?.ownerId || null, gms, effectOwner: fx.ownerId, autoFail });
    for (const t of out.targets) {
      const c = byId[t.id];
      if (!t.save && c && c.ownerId === me && (!only || only(c))) due.push({ fx, c });
    }
  }
  if (!due.length) return null;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
      {due.map(({ fx, c }) => {
        const sh = sheet5e(c);
        const bonus = sh ? derive(sh).saves[fx.data.ability] || 0 : 0;
        const key = `${fx.id}:${c.id}`;
        const found = saveMode(fx.data, saveContext(c, sh, null));
        const mode = modes[key] && modes[key] !== found.mode ? { mode: modes[key], why: '' } : found;
        return (
          <div key={key} role="status" style={{ ...box, display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap', borderColor: 'var(--accent-amber)' }}>
            <span style={{ flex: 1, color: 'var(--accent-amber)' }}>🛡 {plainText(fx.data.name || '') || 'A saving throw'}: {plainText(c.name || '')}, {abilityName(fx.data.ability)} save, DC {fx.data.dc}{fx.data.condition ? ` (or ${fx.data.condition})` : ''}</span>
            {mode.why && <span style={{ color: 'var(--accent-purple)', fontSize: '0.72rem' }}>{mode.mode === 'adv' ? 'advantage' : mode.mode === 'dis' ? 'disadvantage' : ''}{mode.mode !== 'normal' ? ': ' : ''}{mode.why}</span>}
            <ModeSelect value={mode.mode} label={`Advantage on ${plainText(c.name || '')}'s save`} onChange={(v) => setModes(ms => ({ ...ms, [key]: v }))} />
            <button type="button" onClick={() => roll({ expression: saveExpression(sh, bonus, mode.mode), label: `${plainText(c.name || '')}: ${abilityName(fx.data.ability)} save${mode.mode === 'adv' ? ' with advantage' : mode.mode === 'dis' ? ' with disadvantage' : ''} vs ${fx.data.name || 'an effect'}`, visibility: 'public', ref: effectSaveRef(fx.id, c.id) })} style={rollBtn}>
              🎲 Roll {signed(bonus - (sh ? derive(sh).d20Penalty : 0))}
            </button>
          </div>
        );
      })}
    </div>
  );
}
