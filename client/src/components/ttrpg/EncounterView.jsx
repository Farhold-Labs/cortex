import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { derive, CONDITIONS, isDnd5e, applyHp } from '../../ttrpg/dnd5e2024.js';
import {
  blankEncounter, blankEncounterGm, combatant, initiativeRef, encounterRefPrefix, statusFromHp,
  sortByInitiative, nextTurn, previousTurn, applyInitiativeRolls,
  targetRefPrefixes, parseTargetRef, attackOutcome, attackerOf,
  initiativeExpression, encounterXp, xpShare, COINS, blankLoot, lootItem, takeFromLoot, addToSheet,
} from '../../ttrpg/encounter.js';
import { TargetBar } from './SheetsPanel.jsx';
import { initiativeBonus, averageOf } from '../../ttrpg/monster.js';
import { listTableDocs, createTableDoc, deleteTableDoc, updateTableDoc, onTableDocUpdated, onTableRoll, useTableDoc, newDocId } from '../../utils/tableDocs.js';
import { listSheets, openSheet, onSheetUpdated, updateSheet } from '../../utils/sheets.js';
import { currentEncounter } from '../../ttrpg/map.js';
import { plainText } from '../../utils/plainText.js';
import { btn, rollBtn, labelStyle, inputStyle, box } from './sheetUi.jsx';
import { useMonsters, StatBlock, ensureSrdMonster, srdTaken } from './MonsterViews.jsx';
import { SrdPicker } from './SrdBrowser.jsx';
import { useEffects, startEffect, EffectForm, SaveEffects, adjusted, RuleSelect } from './SavingThrows.jsx';
import { parseDefenses, sheetDefenses } from '../../ttrpg/damage.js';
import { blankEffect } from '../../ttrpg/saves.js';
import { editionOf } from '../../srd/index.js';

/**
 * Initiative and encounters (v2.160.0). The GM runs it; everyone at the table
 * follows the order live. A monster's hit points stay in the GMs' half; the
 * table sees Bloodied or Down.
 */

const STATUS = { bloodied: { word: 'Bloodied', color: 'var(--accent-amber)' }, down: { word: 'Down', color: 'var(--accent-orange)' } };
const small = { ...btn(), minHeight: '28px', padding: '2px 8px' };

export function EncounterTab(props) {
  const { wave, isGm, fetchAPI, e2ee, showToast } = props;
  const [list, setList] = useState(null);
  const [openId, setOpenId] = useState(null);
  const [name, setName] = useState('');
  const e2eeRef = useRef(e2ee); e2eeRef.current = e2ee;
  const load = useCallback(async () => {
    try { setList(await listTableDocs(fetchAPI, e2eeRef.current, wave.id, 'encounter')); } catch { setList([]); }
  }, [fetchAPI, wave.id, e2ee?.isUnlocked]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { load(); }, [load]);
  useEffect(() => onTableDocUpdated(({ waveId, kind }) => { if (waveId === wave.id && kind === 'encounter') load(); }), [wave.id, load]);
  // A player lands on the running encounter: the one the GM touched last, if
  // more than one is open. And follows it (v2.173.0): this tab stays mounted,
  // so when the GM ended one and started the next, a player was left looking
  // at the ended one, which has no Roll initiative button, and never rolled.
  // One the player opened themselves is kept until it ends; one opened for
  // them moves on to whichever the GM is running now.
  const followed = useRef(null);
  useEffect(() => {
    if (isGm || !list) return;
    const running = currentEncounter(list);
    const open = openId ? list.find(d => d.id === openId) : null;
    if (running && running.id !== openId && (!open || !open.body?.active || followed.current === openId)) {
      followed.current = running.id; setOpenId(running.id);
    } else if (openId && !open) setOpenId(null); // deleted
  }, [list]); // eslint-disable-line react-hooks/exhaustive-deps

  const create = async () => {
    try {
      const id = newDocId(); const gmId = newDocId();
      await createTableDoc(fetchAPI, e2ee, wave, { kind: 'encounter_gm', id: gmId, data: blankEncounterGm(id) });
      await createTableDoc(fetchAPI, e2ee, wave, { kind: 'encounter', id, data: blankEncounter(name.trim(), gmId) });
      setName(''); setOpenId(id);
    } catch (err) { showToast?.(err.message || 'Could not start the encounter', 'error'); }
  };

  if (openId) return <EncounterView {...props} encounterId={openId} onBack={() => { setOpenId(null); load(); }} />;
  const sorted = (list || []).slice().sort((a, b) => (b.body?.active ? 1 : 0) - (a.body?.active ? 1 : 0) || String(b.createdAt).localeCompare(String(a.createdAt)));
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
      {isGm && (
        <div style={{ display: 'flex', gap: '6px' }}>
          <input value={name} onChange={(e) => setName(e.target.value.slice(0, 60))} placeholder="Encounter name" aria-label="Encounter name" style={inputStyle} />
          <button type="button" onClick={create} style={{ ...btn(true), whiteSpace: 'nowrap' }}>+ New</button>
        </div>
      )}
      {!list && <div style={{ color: 'var(--text-dim)' }}>Loading…</div>}
      {list && !list.length && <div style={{ color: 'var(--text-dim)', fontSize: '0.8rem' }}>{isGm ? 'No encounters yet.' : 'No encounter is running.'}</div>}
      {sorted.map(d => (
        <button key={d.id} type="button" onClick={() => { followed.current = null; setOpenId(d.id); }}
          style={{ ...box, textAlign: 'left', cursor: 'pointer', color: 'var(--text-primary)', fontFamily: 'monospace', display: 'flex', gap: '8px', alignItems: 'center' }}>
          <span style={{ flex: 1 }}>{d.body ? plainText(d.body.name || '') || 'Encounter' : '🔒 Unlock encryption to read'}</span>
          {d.body?.active && <span style={{ color: 'var(--accent-green)', fontSize: '0.7rem' }}>{d.body.round ? `ROUND ${d.body.round}` : 'SETTING UP'}</span>}
          {d.body && !d.body.active && <span style={{ color: 'var(--text-dim)', fontSize: '0.7rem' }}>ENDED</span>}
        </button>
      ))}
    </div>
  );
}

function EncounterView(props) {
  const { wave, encounterId, isGm, fetchAPI, e2ee, onBack } = props;
  const pub = useTableDoc({ fetchAPI, e2ee, wave, docId: encounterId, kind: 'encounter' });
  if (pub.error) return <div><button type="button" onClick={onBack} style={btn()}>◀</button> <span style={{ color: 'var(--accent-orange)' }}>{pub.error === 'locked' ? '🔒 Unlock encryption to read this.' : pub.error}</span></div>;
  if (!pub.data) return <div style={{ color: 'var(--text-dim)' }}>Loading…</div>;
  if (isGm && pub.data.gmDocId) return <WithGmHalf {...props} pub={pub} />;
  return <EncounterBody {...props} pub={pub} gm={null} />;
}

function WithGmHalf(props) {
  const gm = useTableDoc({ fetchAPI: props.fetchAPI, e2ee: props.e2ee, wave: props.wave, docId: props.pub.data.gmDocId, kind: 'encounter_gm' });
  return <EncounterBody {...props} gm={gm} />;
}

/** Sheets this person can read, opened: for PCs' HP, conditions and initiative bonus. */
function useSheets(fetchAPI, e2ee, waveId) {
  const [sheets, setSheets] = useState({});
  const e2eeRef = useRef(e2ee); e2eeRef.current = e2ee;
  const load = useCallback(async () => {
    try {
      const list = await listSheets(fetchAPI, waveId);
      const out = {};
      await Promise.all(list.map(async (s) => { try { out[s.id] = { meta: s, data: await openSheet(e2eeRef.current, waveId, s) }; } catch { /* unreadable */ } }));
      setSheets(out);
    } catch { /* keep what we have */ }
  }, [fetchAPI, waveId, e2ee?.isUnlocked]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { load(); }, [load]);
  useEffect(() => onSheetUpdated(({ waveId: w }) => { if (w === waveId) load(); }), [waveId, load]);
  return sheets;
}

function EncounterBody({ wave, table, isGm, names, currentUser, fetchAPI, e2ee, isMobile, showToast, roll, rollQuiet, notifyTurn, gmRollVisibility, pub, gm, onBack, encounterId, targeting, onShare }) {
  const e = pub.data;
  const g = gm?.data || null;
  const sheets = useSheets(fetchAPI, e2ee, wave.id);
  const monsters = useMonsters({ fetchAPI, e2ee: isGm ? e2ee : null, wave: isGm ? wave : { id: '' } });
  const [adding, setAdding] = useState(null); // 'pc' | 'monster' | 'other'
  const [openBlock, setOpenBlock] = useState(null);
  const [notify, setNotify] = useState(true);
  const [rolled, setRolled] = useState({}); // this device's initiative rolls waiting for the GM
  // Saving throws (v2.177.0): effects in this encounter, and one being made.
  const effects = useEffects({ fetchAPI, e2ee, wave, encounterId });
  const [newEffect, setNewEffect] = useState(null);
  const now = (fn) => pub.change(fn, { now: true });
  const nowGm = (fn) => gm?.change(fn, { now: true });

  // The GM's device fills players' initiative from their rolls.
  const fillInitiative = useCallback(async () => {
    if (!isGm || !pub.data) return;
    try {
      const { rolls } = await fetchAPI(`/waves/${encodeURIComponent(wave.id)}/rolls?ref=${encodeURIComponent(encounterRefPrefix(encounterId))}&limit=200`);
      const probe = JSON.parse(JSON.stringify(pub.data));
      if (!applyInitiativeRolls(probe, rolls, encounterId)) return;
      pub.change((d) => { applyInitiativeRolls(d, rolls, encounterId); if (!d.round) d.combatants = sortByInitiative(d.combatants); }, { now: true });
    } catch { /* tried again on the next roll */ }
  }, [isGm, fetchAPI, wave.id, encounterId, pub]);
  useEffect(() => { fillInitiative(); }, [isGm, !!pub.data]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => onTableRoll(({ waveId, ref }) => {
    if (waveId === wave.id && typeof ref === 'string' && ref.startsWith(encounterRefPrefix(encounterId))) fillInitiative();
  }), [wave.id, encounterId, fillInitiative]);

  const all = useMemo(() => [
    ...e.combatants.map(c => ({ ...c, hidden: false })),
    ...(isGm && g ? (g.hidden || []).map(c => ({ ...c, hidden: true })) : []),
  ], [e, g, isGm]);
  const current = e.combatants.find(c => c.id === e.turn);
  const myTurn = current && current.ownerId === currentUser?.id;

  const advance = (back = false) => {
    const probe = JSON.parse(JSON.stringify(e));
    (back ? previousTurn : nextTurn)(probe);
    now(d => { (back ? previousTurn : nextTurn)(d); });
    const next = probe.combatants.find(c => c.id === probe.turn);
    if (!back && notify && next?.ownerId) notifyTurn(next.ownerId);
  };

  // On a monster's turn its stat block opens on the GM's device (v2.173.0),
  // ready to roll at whoever is targeted.
  useEffect(() => {
    if (!isGm || !e.active) return;
    const c = e.combatants.find(x => x.id === e.turn);
    if (c?.monsterId) setOpenBlock(c.id);
  }, [isGm, e.turn, e.active]); // eslint-disable-line react-hooks/exhaustive-deps

  const stat = (id) => g?.stats?.[id] || null;
  // A combatant's damage defenses (v2.178.0): a character's from their sheet, a monster's from its stat block.
  const defensesOf = (c) => {
    if (!c) return null;
    const sh = c.sheetId ? sheets[c.sheetId]?.data : null;
    if (sh) return sheetDefenses(sh);
    const m = c.monsterId ? monsters?.find(x => x.id === c.monsterId)?.body : null;
    return m ? parseDefenses(m.defenses) : null;
  };
  const setHp = (c, delta) => {
    const st = stat(c.id); if (!st) return;
    const hp = Math.max(0, Math.min(st.maxHp, (Number(st.hp) || 0) + delta));
    nowGm(d => { d.stats = { ...d.stats, [c.id]: { ...d.stats[c.id], hp: Math.max(0, Math.min(d.stats[c.id].maxHp, (Number(d.stats[c.id].hp) || 0) + delta)) } }; });
    const status = statusFromHp(hp, st.maxHp);
    if (!c.hidden) now(d => { const x = d.combatants.find(y => y.id === c.id); if (x) x.status = status; });
    else nowGm(d => { const x = d.hidden.find(y => y.id === c.id); if (x) x.status = status; });
  };

  // Straight to the target (v2.175.0): an amount the GM has, not a roll —
  // a stat block's usual damage, or one typed in. A monster's HP here, a
  // character's on their sheet. Negative is damage, positive healing.
  const aimedAt = targeting?.encounter?.id === encounterId && targeting.target ? all.find(c => c.id === targeting.target.id) || null : null;
  const canChange = (c) => !!c && ((!!g && !!stat(c.id)) || (c.kind === 'pc' && !!c.sheetId));
  const applyToTarget = async (raw, what, type = null) => {
    const c = aimedAt;
    if (!canChange(c) || !raw) return;
    // Damage of a known type meets the target's defenses (v2.178.0).
    const adj = raw < 0 && type ? adjusted(-raw, type, defensesOf(c)) : null;
    const delta = adj ? -adj.amount : raw;
    if (adj && !adj.amount) { showToast?.(`${what ? `${what}: ` : ''}${plainText(c.name || '')} is ${adj.why}: no damage`, 'info'); return; }
    if (adj?.why) what = `${what ? `${what}, ` : ''}${adj.why}`;
    try {
      if (stat(c.id)) setHp(c, delta);
      else await updateSheet(fetchAPI, e2ee, wave, c.sheetId, (sh) => applyHp(sh, delta));
      showToast?.(`${what ? `${what}: ` : ''}${Math.abs(delta)} ${delta < 0 ? 'damage' : 'healing'} → ${plainText(c.name || '')}`, 'success');
    } catch (err) { showToast?.(err.message || 'Could not change their hit points', 'error'); }
  };

  const edit = (c, fn) => {
    if (c.hidden) nowGm(d => { const x = (d.hidden || []).find(y => y.id === c.id); if (x) fn(x); });
    else now(d => { const x = d.combatants.find(y => y.id === c.id); if (x) fn(x); });
  };
  const hide = (c, hidden) => {
    const { hidden: _h, ...plain } = c;
    if (hidden) {
      now(d => { d.combatants = d.combatants.filter(x => x.id !== c.id); if (d.turn === c.id) d.turn = null; });
      nowGm(d => { d.hidden = [...(d.hidden || []), plain]; });
    } else {
      nowGm(d => { d.hidden = (d.hidden || []).filter(x => x.id !== c.id); });
      now(d => { d.combatants = d.round ? [...d.combatants, plain] : sortByInitiative([...d.combatants, plain]); });
    }
  };
  const remove = (c) => {
    if (!window.confirm(`Remove ${c.name}?`)) return;
    if (c.hidden) nowGm(d => { d.hidden = (d.hidden || []).filter(x => x.id !== c.id); });
    else now(d => { d.combatants = d.combatants.filter(x => x.id !== c.id); if (d.turn === c.id) d.turn = null; });
    nowGm(d => { const { [c.id]: _gone, ...rest } = d.stats || {}; d.stats = rest; });
  };
  const move = (c, by) => now(d => {
    const i = d.combatants.findIndex(x => x.id === c.id); const j = i + by;
    if (i < 0 || j < 0 || j >= d.combatants.length) return;
    [d.combatants[i], d.combatants[j]] = [d.combatants[j], d.combatants[i]];
  });

  const rollMonsters = async () => {
    for (const c of all.filter(x => x.kind !== 'pc' && x.initiative == null)) {
      const r = await rollQuiet({ expression: `1d20${c.initBonus ? (c.initBonus > 0 ? `+${c.initBonus}` : c.initBonus) : ''}`, visibility: 'gm_secret', ref: initiativeRef(encounterId, c.id) });
      if (r && !r.hidden) edit(c, x => { x.initiative = r.total; });
    }
    if (!e.round) now(d => { d.combatants = sortByInitiative(d.combatants); });
  };

  const rollMine = async (c) => {
    const expression = initiativeExpression(c, c.sheetId ? sheets[c.sheetId]?.data : null);
    const r = await roll({ expression, label: `${plainText(c.name)}: Initiative`, visibility: 'public', ref: initiativeRef(encounterId, c.id) });
    if (r) setRolled(x => ({ ...x, [c.id]: r.total }));
  };

  const end = () => { if (window.confirm(e.active ? 'End this encounter?' : 'Open this encounter again?')) now(d => { d.active = !d.active; }); };
  const removeEncounter = async () => {
    if (!window.confirm('Delete this encounter?')) return;
    try {
      if (e.gmDocId) await deleteTableDoc(fetchAPI, wave.id, e.gmDocId).catch(() => {});
      await deleteTableDoc(fetchAPI, wave.id, encounterId); onBack();
    } catch (err) { showToast?.(err.message || 'Could not delete', 'error'); }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', fontSize: '0.82rem' }}>
      <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
        <button type="button" onClick={onBack} style={btn()} aria-label="All encounters">◀</button>
        <span style={{ flex: 1, color: 'var(--accent-amber)', fontSize: '0.95rem' }}>{plainText(e.name || '') || 'Encounter'}</span>
        <span style={{ color: 'var(--text-dim)' }}>{!e.active ? 'ENDED' : e.round ? `ROUND ${e.round}` : 'SETTING UP'}</span>
        {(pub.saving || gm?.saving) && <span style={{ color: 'var(--text-dim)', fontSize: '0.7rem' }}>saving…</span>}
      </div>

      {myTurn && e.active && <div role="status" style={{ ...box, borderColor: 'var(--accent-green)', color: 'var(--accent-green)' }}>▶ It's your turn{current ? `: ${plainText(current.name)}` : ''}</div>}

      {isGm && (
        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
          <button type="button" disabled={!e.active || !e.combatants.length} onClick={() => advance()} style={btn(true)}>{e.round ? 'Next turn ▶' : 'Start ▶'}</button>
          {e.round > 0 && <button type="button" onClick={() => advance(true)} style={btn()} aria-label="Previous turn">◀ Back</button>}
          <button type="button" onClick={rollMonsters} style={btn()}>Roll for monsters</button>
          {e.active && <button type="button" onClick={() => setNewEffect({ ...blankEffect(encounterId), targets: aimedAt ? [aimedAt.id] : [] })} style={btn(!!newEffect)}>🛡 Saving throw</button>}
          <button type="button" onClick={() => now(d => { d.combatants = sortByInitiative(d.combatants); })} style={btn()}>Sort</button>
          <label style={{ display: 'flex', gap: '4px', alignItems: 'center', color: 'var(--text-dim)', fontSize: '0.72rem' }}>
            <input type="checkbox" checked={notify} onChange={(ev) => setNotify(ev.target.checked)} />Tell players it's their turn
          </label>
        </div>
      )}
      {isGm && e.active && (
        <Attacks wave={wave} table={table} encounterId={encounterId} e={e} g={g} all={all} sheets={sheets} names={names} defensesOf={defensesOf}
          stat={stat} setHp={setHp} nowGm={nowGm} fetchAPI={fetchAPI} e2ee={e2ee} showToast={showToast} onShare={onShare}
          aimedAt={canChange(aimedAt) ? aimedAt : null} applyToTarget={applyToTarget}
          targeting={targeting?.encounter?.id === encounterId ? targeting : null} />
      )}

      {isGm && e.active && newEffect && (
        <EffectForm key={newEffect.createdAt} initial={{ ...newEffect, encounterId }} combatants={all}
          onCancel={() => setNewEffect(null)}
          onCreate={async (x) => {
            try {
              await startEffect({ fetchAPI, e2ee, wave, data: x, rollDamage: (expression, label, ref) => roll({ expression, label, visibility: gmRollVisibility, ref }) });
              setNewEffect(null);
            } catch (err) { showToast?.(err.message || 'Could not start it', 'error'); }
          }} />
      )}
      <SaveEffects effects={effects.effects} rolls={effects.rolls} all={all} me={currentUser?.id} isGm={isGm} gms={table?.gms || []}
        sheets={sheets} monsters={monsters} g={g} stat={stat} setHp={setHp} nowGm={nowGm} editCombatant={isGm ? edit : null} fetchAPI={fetchAPI} e2ee={e2ee} wave={wave}
        roll={roll} rollQuiet={rollQuiet} gmRollVisibility={gmRollVisibility} showToast={showToast} onShare={onShare} defensesOf={isGm ? defensesOf : null} />

      <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }} role="list" aria-label="Initiative order">
        {!all.length && <div style={{ color: 'var(--text-dim)' }}>{isGm ? 'Add characters and monsters below.' : 'Nobody in the order yet.'}</div>}
        {all.map((c) => {
          const isTurn = e.turn === c.id && e.active;
          const sheet = c.sheetId ? sheets[c.sheetId] : null;
          const st = stat(c.id);
          const mine = c.ownerId === currentUser?.id;
          const conditions = c.kind === 'pc' && sheet?.data?.conditions ? sheet.data.conditions : c.conditions || [];
          const block = c.monsterId ? monsters?.find(m => m.id === c.monsterId)?.body : null;
          return (
            <div key={c.id} role="listitem" aria-current={isTurn ? 'true' : undefined}
              style={{ ...box, borderColor: isTurn ? 'var(--accent-green)' : 'var(--border-secondary)', borderLeft: `3px solid ${isTurn ? 'var(--accent-green)' : 'transparent'}`, opacity: c.hidden ? 0.6 : 1, display: 'flex', flexDirection: 'column', gap: '4px' }}>
              <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                {isGm ? (
                  <input aria-label={`${c.name} initiative`} inputMode="numeric" value={c.initiative ?? ''} placeholder="–"
                    onChange={(ev) => { const v = ev.target.value.replace(/[^0-9-]/g, '').slice(0, 3); edit(c, x => { x.initiative = v === '' || v === '-' ? null : Number(v); }); }}
                    style={{ ...inputStyle, width: '3.2em', textAlign: 'center', padding: '4px' }} />
                ) : (
                  <span style={{ width: '2.4em', textAlign: 'center', color: 'var(--accent-amber)', fontSize: '1rem' }}>{c.initiative ?? (rolled[c.id] != null ? `${rolled[c.id]}*` : '–')}</span>
                )}
                <span style={{ flex: '1 1 100px', color: 'var(--text-primary)' }}>
                  {isTurn ? '▶ ' : ''}{plainText(c.name)}
                  {c.kind === 'pc' && c.ownerId && <span style={{ color: 'var(--text-dim)', fontSize: '0.7rem' }}> · {mine ? 'you' : names[c.ownerId] || ''}</span>}
                  {c.hidden && <span style={{ color: 'var(--text-dim)', fontSize: '0.7rem' }}> · hidden</span>}
                </span>
                {c.kind === 'pc' && sheet?.data?.hp && <span style={{ color: 'var(--text-secondary)' }}>HP {sheet.data.hp.current}/{sheet.data.hp.max}</span>}
                {c.status && STATUS[c.status] && <span style={{ color: STATUS[c.status].color, border: `1px solid ${STATUS[c.status].color}`, padding: '0 6px', fontSize: '0.7rem' }}>{STATUS[c.status].word}</span>}
                {!isGm && mine && c.initiative == null && rolled[c.id] == null && e.active && <button type="button" onClick={() => rollMine(c)} style={rollBtn}>Roll initiative</button>}
              </div>
              {isGm && st && (
                <HpRow c={c} st={st} setHp={setHp} />
              )}
              {(conditions.length > 0 || (isGm && c.kind !== 'pc')) && (
                <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap', alignItems: 'center' }}>
                  {conditions.map(x => (
                    <button key={x} type="button" disabled={!isGm || c.kind === 'pc'} onClick={() => edit(c, y => { y.conditions = (y.conditions || []).filter(z => z !== x); })}
                      style={{ ...small, minHeight: '22px', padding: '0 6px', color: 'var(--accent-orange)', borderColor: 'var(--accent-orange)' }}>{x}{isGm && c.kind !== 'pc' ? ' ✕' : ''}</button>
                  ))}
                  {isGm && c.kind !== 'pc' && (
                    <select aria-label={`Add a condition to ${c.name}`} value="" onChange={(ev) => { const x = ev.target.value; if (x) edit(c, y => { y.conditions = [...new Set([...(y.conditions || []), x])]; }); }}
                      style={{ ...inputStyle, width: 'auto', padding: '2px 4px', fontSize: '0.72rem' }}>
                      <option value="">+ condition</option>
                      {CONDITIONS.filter(x => !conditions.includes(x)).map(x => <option key={x} value={x}>{x}</option>)}
                    </select>
                  )}
                </div>
              )}
              {isGm && (
                <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
                  {!c.hidden && <button type="button" onClick={() => move(c, -1)} style={small} aria-label={`Move ${c.name} up`}>▲</button>}
                  {!c.hidden && <button type="button" onClick={() => move(c, 1)} style={small} aria-label={`Move ${c.name} down`}>▼</button>}
                  <button type="button" onClick={() => hide(c, !c.hidden)} style={small}>{c.hidden ? 'Reveal' : 'Hide'}</button>
                  {block && <button type="button" onClick={() => setOpenBlock(openBlock === c.id ? null : c.id)} style={small}>Stat block</button>}
                  <button type="button" onClick={() => remove(c)} style={{ ...small, color: 'var(--text-dim)' }} aria-label={`Remove ${c.name}`}>✕</button>
                </div>
              )}
              {isGm && block && openBlock === c.id && (
                <StatBlock m={block} who={plainText(c.name)}
                  onSaveEffect={e.active ? (spec) => setNewEffect({ ...blankEffect(encounterId), ...spec, name: `${plainText(c.name)}: ${spec.name}`, by: c.id, targets: aimedAt && aimedAt.id !== c.id ? [aimedAt.id] : [], createdAt: new Date().toISOString() }) : undefined}
                  onApply={canChange(aimedAt) && aimedAt.id !== c.id ? (n, what, type) => applyToTarget(-n, what, type) : undefined}
                  applyTo={aimedAt ? plainText(aimedAt.name || '') : null}
                  roll={(expression, label, kind, damageType) => roll({
                  expression, visibility: gmRollVisibility,
                  ...(kind && targeting?.encounter?.id === encounterId ? targeting.aim(kind, label, null, damageType) : { label }),
                })} />
              )}
            </div>
          );
        })}
      </div>

      {isGm && e.active && (
        <AddCombatants adding={adding} setAdding={setAdding} sheets={sheets} names={names} monsters={monsters} e={e} g={g}
          wave={wave} edition={editionOf(table?.system)} fetchAPI={fetchAPI} e2ee={e2ee} showToast={showToast}
          rollQuiet={rollQuiet} onAdd={(list, stats, hidden) => {
            if (stats && Object.keys(stats).length) nowGm(d => { d.stats = { ...(d.stats || {}), ...stats }; if (hidden) d.hidden = [...(d.hidden || []), ...list]; });
            else if (hidden) nowGm(d => { d.hidden = [...(d.hidden || []), ...list]; });
            if (!hidden) now(d => { d.combatants = d.round ? [...d.combatants, ...list] : [...d.combatants, ...list]; });
          }} />
      )}

      {isGm && (!e.active || all.some(c => c.kind === 'monster' && c.status === 'down')) && (
        <Rewards wave={wave} e={e} g={g} all={all} sheets={sheets} monsters={monsters} nowGm={nowGm}
          fetchAPI={fetchAPI} e2ee={e2ee} showToast={showToast} onShare={onShare} />
      )}
      <Loot wave={wave} encounterId={encounterId} e={e} g={g} isGm={isGm} all={all} sheets={sheets} currentUser={currentUser}
        fetchAPI={fetchAPI} e2ee={e2ee} showToast={showToast} />

      {isGm && (
        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '6px' }}>
          <button type="button" onClick={end} style={btn()}>{e.active ? 'End encounter' : 'Open again'}</button>
          <button type="button" onClick={removeEncounter} style={{ ...btn(), color: 'var(--accent-orange)' }}>Delete</button>
        </div>
      )}
    </div>
  );
}

/**
 * Targeted rolls, on a GM's device (v2.172.0). Attack and damage rolls aimed
 * at someone in this encounter carry its ref; this device, which alone holds
 * monsters' AC and hit points, shows each attack against the target's AC
 * (a character's from their sheet) and offers each damage roll to apply, as
 * damage or as healing (a healing spell uses the same button). An applied
 * roll is recorded in the GMs' half, so it's applied once. "Say" posts the
 * outcome to the wave: what players learn is the GM's choice.
 */
const OUTCOME = {
  hit: { word: 'HIT', color: 'var(--accent-green)', say: (a, t) => `🎯 ${a} hits ${t}.` },
  crit: { word: 'CRITICAL', color: 'var(--accent-green)', say: (a, t) => `🎯 ${a} lands a critical hit on ${t}!` },
  miss: { word: 'MISS', color: 'var(--accent-orange)', say: (a, t) => `🎯 ${a} misses ${t}.` },
  fumble: { word: 'MISS (natural 1)', color: 'var(--accent-orange)', say: (a, t) => `🎯 ${a} misses ${t}.` },
};
const ATTACKS_SHOWN = 8;

function Attacks({ wave, table, encounterId, e, g, all, sheets, names, stat, setHp, nowGm, fetchAPI, e2ee, showToast, onShare, targeting, aimedAt, applyToTarget, defensesOf }) {
  const [rolls, setRolls] = useState([]);
  const [choice, setChoice] = useState({}); // the GM's ×1 ½ ×2 0, by roll
  const [busy, setBusy] = useState(null);
  const load = useCallback(async () => {
    try {
      const lists = await Promise.all(targetRefPrefixes(encounterId).map(p =>
        fetchAPI(`/waves/${encodeURIComponent(wave.id)}/rolls?ref=${encodeURIComponent(p)}&limit=${ATTACKS_SHOWN}`)));
      setRolls(lists.flatMap(l => l.rolls || []).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, ATTACKS_SHOWN));
    } catch { /* tried again on the next roll */ }
  }, [fetchAPI, wave.id, encounterId]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => onTableRoll(({ waveId, ref }) => { if (waveId === wave.id && parseTargetRef(ref, encounterId)) load(); }), [wave.id, encounterId, load]);

  const applied = new Set(g?.applied || []);
  const sheetOf = (c) => (c?.sheetId && sheets[c.sheetId]?.data && isDnd5e(sheets[c.sheetId].data.system) ? sheets[c.sheetId].data : null);
  const acOf = (c) => { const st = stat(c.id); if (st?.ac != null && st.ac !== '') return Number(st.ac); const sh = sheetOf(c); return sh ? derive(sh).armorClass.value : null; };
  const canApply = (c) => !!g && (!!stat(c.id) || !!sheetOf(c));
  const apply = async (r, c, sign, amount = null) => {
    setBusy(r.id);
    try {
      const n = sign * (amount ?? (Number(r.total) || 0));
      if (stat(c.id)) setHp(c, n);
      else await updateSheet(fetchAPI, e2ee, wave, c.sheetId, (s) => applyHp(s, n));
      nowGm(d => { d.applied = [...(d.applied || []), r.id].slice(-200); });
    } catch (err) { showToast?.(err.message || 'Could not apply it', 'error'); }
    finally { setBusy(null); }
  };

  const nameOf = (c) => plainText(c?.name || '') || 'someone';
  return (
    <div style={{ ...box, display: 'flex', flexDirection: 'column', gap: '6px' }}>
      <div style={{ ...labelStyle, margin: 0 }}>🎯 ATTACKS</div>
      {targeting && (
        <>
          <div style={{ color: 'var(--text-dim)', fontSize: '0.7rem' }}>Your stat-block rolls go at:</div>
          <TargetBar targeting={targeting} />
          {aimedAt && <ApplyAmount who={plainText(aimedAt.name || '')} onApply={applyToTarget} />}
        </>
      )}
      {!rolls.length && <div style={{ color: 'var(--text-dim)', fontSize: '0.75rem' }}>No aimed rolls yet. Players pick a target on their sheet or tap a token on the map; their attack and damage rolls show here.</div>}
      {rolls.map(r => {
        const ref = parseTargetRef(r.ref, encounterId);
        const t = ref && all.find(c => c.id === ref.combatantId);
        const a = attackerOf(r, e, table?.gms || []);
        const who = a ? nameOf(a) : (names?.[r.rollerId] || 'Someone');
        if (!t) return null;
        if (ref.kind === 'attack') {
          const ac = acOf(t);
          const o = OUTCOME[attackOutcome(r, ac)];
          return (
            <div key={r.id} style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }} data-aimed="attack">
              <span style={{ flex: 1, minWidth: '10em' }}>{who} → {nameOf(t)}: <strong>{r.total}</strong>{ac != null ? <span style={{ color: 'var(--text-dim)' }}> vs AC {ac}</span> : <span style={{ color: 'var(--text-dim)' }}> (no AC known)</span>}</span>
              {o && <span style={{ color: o.color, fontWeight: 700 }}>{o.word}</span>}
              {o && onShare && <button type="button" onClick={() => onShare(o.say(who, nameOf(t)))} style={{ ...btn(), minHeight: '28px', padding: '2px 8px' }}>Say</button>}
            </div>
          );
        }
        const done = applied.has(r.id);
        // Against the target's defenses (v2.178.0), when the roll says its type.
        const adj = r.total != null ? adjusted(Number(r.total) || 0, ref.damageType, defensesOf?.(t), choice[r.id]) : null;
        return (
          <div key={r.id} style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }} data-aimed="damage">
            <span style={{ flex: 1, minWidth: '10em' }}>{who} → {nameOf(t)}: <strong>{r.total}</strong>{ref.damageType ? <span style={{ color: 'var(--text-dim)' }}> {ref.damageType}</span> : ''}
              {adj && adj.amount !== Number(r.total) && <span> → <strong>{adj.amount}</strong></span>}
              {adj?.why && <span style={{ color: 'var(--accent-purple)' }}> · {adj.why}</span>}</span>
            {done ? <span style={{ color: 'var(--text-dim)' }}>✓ applied</span> : canApply(t) ? (
              <>
                {adj && <RuleSelect value={choice[r.id] ?? adj.rule} label={`Damage multiplier for ${nameOf(t)}`} onChange={(v) => setChoice(cs => ({ ...cs, [r.id]: v }))} />}
                <button type="button" disabled={busy === r.id} onClick={() => apply(r, t, -1, adj ? adj.amount : null)} style={{ ...btn(), minHeight: '28px', padding: '2px 8px', color: 'var(--accent-orange)' }}>Apply as damage</button>
                <button type="button" disabled={busy === r.id} onClick={() => apply(r, t, 1)} style={{ ...btn(), minHeight: '28px', padding: '2px 8px', color: 'var(--accent-green)' }}>as healing</button>
              </>
            ) : <span style={{ color: 'var(--text-dim)', fontSize: '0.7rem' }}>no hit points to change</span>}
          </div>
        );
      })}
    </div>
  );
}

/** An amount typed in and applied to the target, as damage or healing (v2.175.0). */
function ApplyAmount({ who, onApply }) {
  const [amount, setAmount] = useState('');
  const n = Math.floor(Number(amount));
  const go = (sign) => { if (n) { onApply(sign * n); setAmount(''); } };
  return (
    <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
      <span style={{ color: 'var(--text-secondary)' }}>{who}:</span>
      <input aria-label={`Amount for ${who}`} inputMode="numeric" value={amount} placeholder="0"
        onChange={(ev) => setAmount(ev.target.value.replace(/[^0-9]/g, '').slice(0, 4))}
        onKeyDown={(ev) => { if (ev.key === 'Enter') go(-1); }}
        style={{ ...inputStyle, width: '3.6em', padding: '3px 6px' }} />
      <button type="button" disabled={!n} onClick={() => go(-1)} style={{ ...small, color: 'var(--accent-orange)' }}>Damage</button>
      <button type="button" disabled={!n} onClick={() => go(1)} style={{ ...small, color: 'var(--accent-green)' }}>Heal</button>
    </div>
  );
}

function HpRow({ c, st, setHp }) {
  const [amount, setAmount] = useState('');
  const n = Math.floor(Number(amount));
  return (
    <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
      <span style={{ color: statusFromHp(st.hp, st.maxHp) === 'down' ? 'var(--accent-orange)' : 'var(--text-primary)' }} aria-label={`${c.name} hit points`}>HP {st.hp}/{st.maxHp}</span>
      {st.ac != null && <span style={{ color: 'var(--text-dim)' }}>AC {st.ac}</span>}
      <input aria-label={`Amount for ${c.name}`} inputMode="numeric" value={amount} placeholder="0" onChange={(ev) => setAmount(ev.target.value.replace(/[^0-9]/g, '').slice(0, 4))} style={{ ...inputStyle, width: '3.6em', padding: '3px 6px' }} />
      <button type="button" disabled={!n} onClick={() => { setHp(c, -n); setAmount(''); }} style={{ ...small, color: 'var(--accent-orange)' }}>Damage</button>
      <button type="button" disabled={!n} onClick={() => { setHp(c, n); setAmount(''); }} style={{ ...small, color: 'var(--accent-green)' }}>Heal</button>
      <span style={{ color: 'var(--text-dim)', fontSize: '0.68rem' }}>(GMs only)</span>
    </div>
  );
}

function AddCombatants({ adding, setAdding, sheets, names, monsters: library, e, g, rollQuiet, onAdd, wave, edition, fetchAPI, e2ee, showToast }) {
  const [monsterId, setMonsterId] = useState('');
  // An SRD monster chosen here goes into the library first (v2.176.0); until
  // the library reloads, the new stat block is kept here so it can be added.
  const [fromSrd, setFromSrd] = useState(false);
  const [fresh, setFresh] = useState(null);
  const monsters = fresh && !(library || []).some(m => m.id === fresh.id) ? [...(library || []), fresh] : library;
  const pickSrd = async (m) => {
    try {
      const { doc, added } = await ensureSrdMonster({ fetchAPI, e2ee, wave, monsters, m });
      if (added) { setFresh(doc); showToast?.(`${m.name} added to your stat blocks`, 'success'); }
      setMonsterId(doc.id);
      setFromSrd(false);
    } catch (err) { showToast?.(err.message || 'Could not add the monster', 'error'); }
  };
  const [count, setCount] = useState(1);
  const [hpMode, setHpMode] = useState('average');
  const [hidden, setHidden] = useState(false);
  const [other, setOther] = useState('');
  const present = new Set([...e.combatants, ...((g?.hidden) || [])].map(c => c.sheetId).filter(Boolean));
  const pcs = Object.values(sheets).filter(s => !present.has(s.meta.id));

  const addPcs = (list) => onAdd(list.map(s => {
    const bonus = isDnd5e(s.data.system) ? derive(s.data).initiative : 0;
    return combatant({ name: plainText(s.data.name || '') || 'Character', kind: 'pc', ownerId: s.meta.ownerId, sheetId: s.meta.id, initBonus: bonus });
  }), null, false);

  const addMonsters = async () => {
    const doc = monsters?.find(m => m.id === monsterId); const m = doc?.body;
    if (!m) return;
    const base = plainText(m.name || '') || 'Monster';
    const taken = [...e.combatants, ...((g?.hidden) || [])].filter(c => c.monsterId === doc.id).length;
    const n = Math.max(1, Math.min(20, Number(count) || 1));
    const list = []; const stats = {};
    for (let i = 0; i < n; i++) {
      const c = combatant({ name: n > 1 || taken ? `${base} ${taken + i + 1}` : base, kind: 'monster', monsterId: doc.id, initBonus: initiativeBonus(m) });
      let hp = Number(m.hp) || averageOf(m.hpFormula) || 1;
      if (hpMode === 'roll' && m.hpFormula) {
        const r = await rollQuiet({ expression: m.hpFormula, visibility: 'gm_secret' });
        if (r && !r.hidden) hp = Math.max(1, r.total);
      }
      stats[c.id] = { hp, maxHp: hp, ac: m.ac ?? null };
      list.push(c);
    }
    onAdd(list, stats, hidden);
    setAdding(null);
  };

  return (
    <div style={{ ...box, display: 'flex', flexDirection: 'column', gap: '8px' }}>
      <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
        <span style={{ ...labelStyle, margin: 0, alignSelf: 'center' }}>ADD</span>
        {[['pc', 'Characters'], ['monster', 'Monsters'], ['other', 'Other']].map(([k, l]) => (
          <button key={k} type="button" onClick={() => setAdding(adding === k ? null : k)} style={{ ...btn(adding === k), minHeight: '30px', padding: '2px 10px' }}>{l}</button>
        ))}
      </div>
      {adding === 'pc' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
          {!pcs.length && <div style={{ color: 'var(--text-dim)' }}>Every sheet at the table is in already.</div>}
          {pcs.length > 1 && <button type="button" onClick={() => { addPcs(pcs); setAdding(null); }} style={btn(true)}>Add all {pcs.length}</button>}
          {pcs.map(s => (
            <button key={s.meta.id} type="button" onClick={() => addPcs([s])} style={{ ...btn(), textAlign: 'left' }}>
              {plainText(s.data.name || '') || 'Character'} <span style={{ color: 'var(--text-dim)' }}>· {names[s.meta.ownerId] || ''}</span>
            </button>
          ))}
        </div>
      )}
      {adding === 'monster' && fromSrd && (
        <SrdPicker edition={edition} kind="monsters" title="Monsters from the SRD" pickLabel="Use this one"
          taken={srdTaken(monsters, edition)} takenLabel="Already in your stat blocks"
          onClose={() => setFromSrd(false)} onPick={pickSrd} />
      )}
      {adding === 'monster' && !fromSrd && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
          <button type="button" onClick={() => setFromSrd(true)} style={{ ...btn(), alignSelf: 'flex-start' }}>+ From the SRD</button>
          {!monsters?.length && <div style={{ color: 'var(--text-dim)' }}>No stat blocks yet: pick one from the SRD, or make your own in Monsters.</div>}
          {monsters?.length > 0 && (
            <>
              <select aria-label="Monster" value={monsterId} onChange={(ev) => setMonsterId(ev.target.value)} style={inputStyle}>
                <option value="">Choose a stat block…</option>
                {monsters.filter(m => m.body).map(m => <option key={m.id} value={m.id}>{plainText(m.body.name || '')} (CR {m.body.cr})</option>)}
              </select>
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
                <label style={{ display: 'flex', gap: '4px', alignItems: 'center' }}>How many
                  <input aria-label="How many" inputMode="numeric" value={count} onChange={(ev) => setCount(ev.target.value.replace(/[^0-9]/g, '').slice(0, 2))} style={{ ...inputStyle, width: '3em' }} /></label>
                <select aria-label="Hit points" value={hpMode} onChange={(ev) => setHpMode(ev.target.value)} style={{ ...inputStyle, width: 'auto' }}>
                  <option value="average">Average HP</option><option value="roll">Roll HP</option>
                </select>
                <label style={{ display: 'flex', gap: '4px', alignItems: 'center' }}><input type="checkbox" checked={hidden} onChange={(ev) => setHidden(ev.target.checked)} />Hidden</label>
              </div>
              <button type="button" disabled={!monsterId} onClick={addMonsters} style={btn(true)}>Add</button>
            </>
          )}
        </div>
      )}
      {adding === 'other' && (
        <div style={{ display: 'flex', gap: '6px' }}>
          <input aria-label="Name" value={other} placeholder="Name (an ally, a lair action…)" onChange={(ev) => setOther(ev.target.value.slice(0, 60))} style={inputStyle} />
          <button type="button" disabled={!other.trim()} onClick={() => { onAdd([combatant({ name: other.trim(), kind: 'other' })], null, false); setOther(''); setAdding(null); }} style={btn(true)}>Add</button>
        </div>
      )}
    </div>
  );
}

/**
 * Rewards (v2.173.0), on a GM's device: the experience the beaten monsters
 * are worth (by Challenge Rating, from their stat blocks), shared among the
 * characters chosen and added to their sheets; and an item or coins given
 * straight to one character. What was given is kept in the GMs' half, so a
 * second GM sees it was done. Telling the table is a choice.
 */
function Rewards({ wave, e, g, all, sheets, monsters, nowGm, fetchAPI, e2ee, showToast, onShare }) {
  const pcs = all.filter(c => c.kind === 'pc' && c.sheetId && sheets[c.sheetId]);
  const xp = encounterXp(e, g, (id) => monsters?.find(m => m.id === id)?.body);
  const [total, setTotal] = useState(null); // null: what the monsters are worth
  const [skip, setSkip] = useState(() => new Set()); // sheet ids not getting a share
  const [tell, setTell] = useState(true);
  const [busy, setBusy] = useState(false);
  const [gift, setGift] = useState({ sheetId: '', name: '', qty: '1', coin: '' });
  const amount = total == null ? xp.total : Number(total) || 0;
  const who = pcs.filter(c => !skip.has(c.sheetId));
  const each = xpShare(amount, who.length);
  const given = g?.xpGiven || [];
  const nameOf = (c) => plainText(c.name || '') || 'Character';

  const giveXp = async () => {
    if (!each || busy) return;
    if (given.length && !window.confirm(`Experience was already given for this encounter (${given.map(x => `${x.each} each`).join(', ')}). Give ${each} each again?`)) return;
    setBusy(true);
    const done = [];
    for (const c of who) {
      try { await updateSheet(fetchAPI, e2ee, wave, c.sheetId, (s) => { s.xp = (Number(s.xp) || 0) + each; }); done.push(nameOf(c)); }
      catch (err) { showToast?.(`${nameOf(c)}: ${err.message || 'could not add the XP'}`, 'error'); }
    }
    if (done.length) {
      nowGm(d => { d.xpGiven = [...(d.xpGiven || []), { at: new Date().toISOString(), each, to: done }].slice(-20); });
      if (tell && onShare) onShare(`🏆 ${done.join(', ')} ${done.length > 1 ? 'each gain' : 'gains'} ${each} XP.`);
      setTotal(null);
    }
    setBusy(false);
  };

  const giveItem = async () => {
    const c = pcs.find(x => x.sheetId === gift.sheetId);
    const qty = Math.max(1, Math.floor(Number(gift.qty) || 1));
    if (!c || (!gift.coin && !gift.name.trim()) || busy) return;
    setBusy(true);
    const got = { name: gift.coin || gift.name.trim().slice(0, 80), qty, coin: gift.coin || null };
    try {
      await updateSheet(fetchAPI, e2ee, wave, c.sheetId, (s) => addToSheet(s, got));
      if (tell && onShare) onShare(`🎁 ${nameOf(c)} gets ${got.coin ? `${qty} ${got.coin}` : `${got.name}${qty > 1 ? ` ×${qty}` : ''}`}.`);
      setGift(x => ({ ...x, name: '', qty: '1' }));
      showToast?.(`Given to ${nameOf(c)}`, 'success');
    } catch (err) { showToast?.(err.message || 'Could not give it', 'error'); }
    setBusy(false);
  };

  return (
    <div style={{ ...box, display: 'flex', flexDirection: 'column', gap: '8px' }} aria-label="Rewards">
      <div style={{ ...labelStyle, margin: 0 }}>🏆 REWARDS</div>
      {!pcs.length && <div style={{ color: 'var(--text-dim)' }}>Add characters to the encounter to give them experience or items.</div>}
      {pcs.length > 0 && (
        <>
          <div style={{ color: 'var(--text-secondary)', fontSize: '0.76rem' }}>
            {xp.from.length ? `Beaten: ${xp.from.map(x => `${plainText(x.name)} (${x.xp})`).join(', ')}` : 'No monster is Down yet.'}
          </div>
          <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
            <label style={{ display: 'flex', gap: '4px', alignItems: 'center' }}>XP
              <input aria-label="Experience to share" inputMode="numeric" value={total ?? String(xp.total)} onChange={(ev) => setTotal(ev.target.value.replace(/[^0-9]/g, '').slice(0, 7))}
                style={{ ...inputStyle, width: '6em', padding: '3px 6px' }} /></label>
            <span style={{ color: 'var(--text-dim)' }}>÷ {who.length} = {each} each</span>
            <button type="button" disabled={!each || busy} onClick={giveXp} style={{ ...btn(true), minHeight: '30px', padding: '2px 10px' }}>Give XP</button>
          </div>
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            {pcs.map(c => (
              <label key={c.id} style={{ display: 'flex', gap: '4px', alignItems: 'center', fontSize: '0.76rem' }}>
                <input type="checkbox" checked={!skip.has(c.sheetId)} onChange={(ev) => setSkip(s => { const n = new Set(s); if (ev.target.checked) n.delete(c.sheetId); else n.add(c.sheetId); return n; })} />{nameOf(c)}
              </label>
            ))}
          </div>
          {given.length > 0 && <div style={{ color: 'var(--text-dim)', fontSize: '0.72rem' }}>Given: {given.map(x => `${x.each} XP to ${x.to.join(', ')}`).join('; ')}</div>}

          <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap', borderTop: '1px solid var(--border-secondary)', paddingTop: '8px' }}>
            <select aria-label="Give to" value={gift.sheetId} onChange={(ev) => setGift(x => ({ ...x, sheetId: ev.target.value }))} style={{ ...inputStyle, width: 'auto' }}>
              <option value="">Give to…</option>
              {pcs.map(c => <option key={c.id} value={c.sheetId}>{nameOf(c)}</option>)}
            </select>
            <select aria-label="Item or coins" value={gift.coin} onChange={(ev) => setGift(x => ({ ...x, coin: ev.target.value }))} style={{ ...inputStyle, width: 'auto' }}>
              <option value="">an item</option>
              {COINS.map(k => <option key={k} value={k}>{k}</option>)}
            </select>
            {!gift.coin && <input aria-label="Item" value={gift.name} placeholder="Potion of Healing" onChange={(ev) => setGift(x => ({ ...x, name: ev.target.value.slice(0, 80) }))} style={{ ...inputStyle, flex: '1 1 8em', width: 'auto' }} />}
            <input aria-label="How many" inputMode="numeric" value={gift.qty} onChange={(ev) => setGift(x => ({ ...x, qty: ev.target.value.replace(/[^0-9]/g, '').slice(0, 6) }))} style={{ ...inputStyle, width: '4.5em' }} />
            <button type="button" disabled={busy || !gift.sheetId || (!gift.coin && !gift.name.trim())} onClick={giveItem} style={{ ...btn(), minHeight: '30px', padding: '2px 10px' }}>Give</button>
          </div>
          {onShare && <label style={{ display: 'flex', gap: '4px', alignItems: 'center', color: 'var(--text-dim)', fontSize: '0.72rem' }}><input type="checkbox" checked={tell} onChange={(ev) => setTell(ev.target.checked)} />Tell the table</label>}
        </>
      )}
    </div>
  );
}

/**
 * Loot (v2.173.0): piles the whole table sees, a fallen monster's or the
 * encounter's spoils. The GM makes them and fills them; anyone takes from
 * one into a character of theirs in the encounter. Taking writes the pile
 * first, checked against its version, so the same thing can't be taken
 * twice; then the sheet. If the sheet can't be written, it goes back.
 */
function useLoot({ fetchAPI, e2ee, wave, encounterId }) {
  const [piles, setPiles] = useState([]);
  const e2eeRef = useRef(e2ee); e2eeRef.current = e2ee;
  const load = useCallback(async () => {
    try { setPiles((await listTableDocs(fetchAPI, e2eeRef.current, wave.id, 'loot')).filter(d => d.body?.encounterId === encounterId)); } catch { /* keep */ }
  }, [fetchAPI, wave.id, encounterId, e2ee?.isUnlocked]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { load(); }, [load]);
  useEffect(() => onTableDocUpdated(({ waveId, kind }) => { if (waveId === wave.id && kind === 'loot') load(); }), [wave.id, load]);
  return { piles, reload: load };
}

function Loot({ wave, encounterId, e, g, isGm, all, sheets, currentUser, fetchAPI, e2ee, showToast }) {
  const { piles, reload } = useLoot({ fetchAPI, e2ee, wave, encounterId });
  const [from, setFrom] = useState('');
  const [busy, setBusy] = useState(false);
  const me = currentUser?.id;
  // Where a player's take goes: a character of theirs in this encounter.
  const mine = all.filter(c => c.kind === 'pc' && c.sheetId && c.ownerId === me);
  const [into, setInto] = useState('');
  const target = mine.find(c => c.sheetId === into) || mine[0] || null;
  const pcCount = all.filter(c => c.kind === 'pc').length;
  const bodies = all.filter(c => c.kind === 'monster' && c.status === 'down' && !c.hidden && !piles.some(p => p.body?.combatantId === c.id));

  const makePile = async () => {
    const c = all.find(x => x.id === from);
    try {
      await createTableDoc(fetchAPI, e2ee, wave, { kind: 'loot', data: blankLoot({ encounterId, combatantId: c?.id || null, name: c ? plainText(c.name || '') : 'Spoils' }) });
      setFrom(''); reload();
    } catch (err) { showToast?.(err.message || 'Could not make the pile', 'error'); }
  };

  const take = async (pile, item, qty) => {
    if (!target || busy) return;
    setBusy(true);
    let got = null;
    const who = { by: me, character: plainText(target.name || '') };
    try {
      await updateTableDoc(fetchAPI, e2ee, wave, pile, (d) => {
        got = takeFromLoot(d, item.id, qty, who);
        if (!got) throw Object.assign(new Error('Someone took it first'), { gone: true });
      });
    } catch (err) { showToast?.(err.message || 'Could not take it', err.gone ? 'info' : 'error'); setBusy(false); reload(); return; }
    try {
      await updateSheet(fetchAPI, e2ee, wave, target.sheetId, (s) => addToSheet(s, got));
      showToast?.(`${got.coin ? `${got.qty} ${got.coin}` : got.name} → ${plainText(target.name || '')}`, 'success');
    } catch (err) {
      // Put it back, so it isn't lost between the pile and the sheet.
      await updateTableDoc(fetchAPI, e2ee, wave, { ...pile, version: pile.version }, (d) => {
        d.items = [...(d.items || []), lootItem(got)];
        d.taken = (d.taken || []).filter((x, i, list) => !(i === list.length - 1 && x.by === me));
      }).catch(() => {});
      showToast?.(err.message || 'Could not add it to your sheet', 'error');
    }
    setBusy(false); reload();
  };

  if (!isGm && !piles.length) return null;
  return (
    <div style={{ ...box, display: 'flex', flexDirection: 'column', gap: '8px' }} aria-label="Loot">
      <div style={{ ...labelStyle, margin: 0 }}>💰 LOOT</div>
      {isGm && (
        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
          <select aria-label="Loot from" value={from} onChange={(ev) => setFrom(ev.target.value)} style={{ ...inputStyle, width: 'auto', flex: '1 1 10em' }}>
            <option value="">The encounter's spoils</option>
            {bodies.map(c => <option key={c.id} value={c.id}>{plainText(c.name || '')}'s body</option>)}
          </select>
          <button type="button" onClick={makePile} style={{ ...btn(), minHeight: '30px', padding: '2px 10px' }}>+ Loot pile</button>
        </div>
      )}
      {!isGm && mine.length > 1 && (
        <select aria-label="Take into" value={target?.sheetId || ''} onChange={(ev) => setInto(ev.target.value)} style={{ ...inputStyle, width: 'auto' }}>
          {mine.map(c => <option key={c.id} value={c.sheetId}>Into {plainText(c.name || '')}</option>)}
        </select>
      )}
      {!isGm && !mine.length && <div style={{ color: 'var(--text-dim)', fontSize: '0.74rem' }}>You need a character in this encounter to take anything.</div>}
      {piles.map(p => <LootPile key={p.id} pile={p} isGm={isGm} canTake={!isGm && !!target} busy={busy} pcCount={pcCount}
        wave={wave} fetchAPI={fetchAPI} e2ee={e2ee} showToast={showToast} reload={reload} onTake={(item, qty) => take(p, item, qty)} />)}
    </div>
  );
}

function LootPile({ pile, isGm, canTake, busy, pcCount, wave, fetchAPI, e2ee, showToast, reload, onTake }) {
  const d = pile.body;
  const [add, setAdd] = useState({ name: '', qty: '1', coin: '' });
  if (!d) return <div style={{ color: 'var(--text-dim)' }}>🔒 Unlock encryption to read this.</div>;
  const edit = async (fn) => {
    try { await updateTableDoc(fetchAPI, e2ee, wave, pile, fn); reload(); } catch (err) { showToast?.(err.message || 'Could not change it', 'error'); }
  };
  const remove = async () => {
    if (!window.confirm(`Remove ${plainText(d.name || 'this pile')}?`)) return;
    try { await deleteTableDoc(fetchAPI, wave.id, pile.id); reload(); } catch (err) { showToast?.(err.message || 'Could not remove it', 'error'); }
  };
  const label = (it) => (it.coin ? `${it.qty} ${it.coin}` : `${plainText(it.name)}${it.qty > 1 ? ` ×${it.qty}` : ''}`);
  return (
    <div style={{ borderTop: '1px solid var(--border-secondary)', paddingTop: '6px', display: 'flex', flexDirection: 'column', gap: '4px' }}>
      <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
        <span style={{ flex: 1, color: 'var(--accent-amber)' }}>{plainText(d.name || 'Loot')}</span>
        {isGm && <button type="button" onClick={remove} aria-label={`Remove ${d.name}`} style={{ ...small, color: 'var(--text-dim)' }}>✕</button>}
      </div>
      {!(d.items || []).length && <div style={{ color: 'var(--text-dim)', fontSize: '0.74rem' }}>{isGm ? 'Empty: add what they find.' : 'Nothing left.'}</div>}
      {(d.items || []).map(it => {
        const share = it.coin && pcCount > 1 ? Math.floor(it.qty / pcCount) : 0;
        return (
          <div key={it.id} style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
            <span style={{ flex: 1 }}>{label(it)}</span>
            {canTake && !it.coin && it.qty > 1 && <button type="button" disabled={busy} onClick={() => onTake(it, 1)} style={small}>Take 1</button>}
            {canTake && share >= 1 && share < it.qty && <button type="button" disabled={busy} onClick={() => onTake(it, share)} style={small}>Take a share ({share})</button>}
            {canTake && <button type="button" disabled={busy} onClick={() => onTake(it, it.qty)} style={{ ...small, color: 'var(--accent-green)' }}>{it.qty > 1 ? 'Take all' : 'Take'}</button>}
            {isGm && <button type="button" onClick={() => edit(x => { x.items = (x.items || []).filter(y => y.id !== it.id); })} aria-label={`Remove ${it.name} from the pile`} style={{ ...small, color: 'var(--text-dim)' }}>✕</button>}
          </div>
        );
      })}
      {isGm && (
        <div style={{ display: 'flex', gap: '4px', alignItems: 'center', flexWrap: 'wrap' }}>
          <select aria-label="Item or coins" value={add.coin} onChange={(ev) => setAdd(x => ({ ...x, coin: ev.target.value }))} style={{ ...inputStyle, width: 'auto', padding: '3px' }}>
            <option value="">item</option>
            {COINS.map(k => <option key={k} value={k}>{k}</option>)}
          </select>
          {!add.coin && <input aria-label="Item" value={add.name} placeholder="Shortsword" onChange={(ev) => setAdd(x => ({ ...x, name: ev.target.value.slice(0, 80) }))} style={{ ...inputStyle, flex: '1 1 7em', width: 'auto', padding: '3px 6px' }} />}
          <input aria-label="How many" inputMode="numeric" value={add.qty} onChange={(ev) => setAdd(x => ({ ...x, qty: ev.target.value.replace(/[^0-9]/g, '').slice(0, 6) }))} style={{ ...inputStyle, width: '4em', padding: '3px 6px' }} />
          <button type="button" disabled={!add.coin && !add.name.trim()} onClick={() => { const item = lootItem({ name: add.name.trim(), qty: add.qty, coin: add.coin || null }); edit(x => { x.items = [...(x.items || []), item]; }); setAdd(x => ({ ...x, name: '', qty: '1' })); }} style={small}>Add</button>
        </div>
      )}
      {(d.taken || []).length > 0 && (
        <div style={{ color: 'var(--text-dim)', fontSize: '0.7rem' }}>
          {(d.taken || []).slice(-5).map((t, i) => <div key={i}>{plainText(t.character || '')} took {t.coin ? `${t.qty} ${t.coin}` : `${plainText(t.name)}${t.qty > 1 ? ` ×${t.qty}` : ''}`}</div>)}
        </div>
      )}
    </div>
  );
}
