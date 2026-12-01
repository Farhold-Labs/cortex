import React, { useCallback, useEffect, useRef, useState } from 'react';
import { GlowText } from '../ui/SimpleComponents.jsx';
import { SYSTEM_LABELS } from '../../utils/rolls.js';
import { plainText } from '../../utils/plainText.js';
import { listSheets, openSheet, createSheet, deleteSheet, onSheetUpdated, useSheet, assignSheet } from '../../utils/sheets.js';
import { blankSheet, isDnd5e } from '../../ttrpg/dnd5e2024.js';
import { blankGenericSheet, GENERIC_PRESETS } from '../../ttrpg/generic.js';
import { btn, labelStyle, inputStyle, box } from './sheetUi.jsx';
import Dnd5eSheet from './Dnd5eSheet.jsx';
import { useEffects, startEffect, EffectForm, PendingSaves } from './SavingThrows.jsx';
import GenericSheet from './GenericSheet.jsx';

/**
 * Character sheets at a table (v2.159.0, docs/ttrpg/README.md phase 2). Since
 * v2.169.0 they're the first tab of the table panel (TablePanel.jsx), beside
 * the encounter and the map, rather than a panel of their own. The
 * list shows your sheets and the others you may see (the server decides);
 * a sheet opens in place, and its rolls go into the wave.
 */

const VIS_LABELS = { table: 'Everyone at the table', gm: 'Only me and the GMs' };

/**
 * The side panel (the whole screen on a phone). With `scroll={false}` the
 * body doesn't scroll and its children do, so each tab of the table panel
 * keeps its own place. `wide` is true (960 pixels) or a CSS width.
 */
export function Frame({ isMobile, onClose, title, left, right, children, label = "Close", wide = false, scroll = true }) {
  return (
    <aside
      role="dialog" aria-label={title}
      style={{
        position: 'fixed', zIndex: 1500, background: 'var(--bg-surface)', display: 'flex', flexDirection: 'column', fontFamily: 'monospace',
        ...(isMobile
          ? { inset: 0, paddingTop: 'env(safe-area-inset-top)', paddingBottom: 'env(safe-area-inset-bottom)' }
          : { top: 0, right: 0, bottom: 0, width: typeof wide === 'string' ? wide : wide ? 'min(960px, 100vw)' : 'min(460px, 100vw)', borderLeft: '1px solid var(--accent-purple)', boxShadow: '-8px 0 24px rgba(0,0,0,0.4)' }),
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '10px 12px', borderBottom: '1px solid var(--border-secondary)' }}>
        {left}
        <div style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          <GlowText color="var(--accent-purple)" size="0.95rem">{title}</GlowText>
        </div>
        {right}
        <button type="button" onClick={onClose} aria-label={label} style={btn()}>✕</button>
      </div>
      {scroll
        ? <div style={{ flex: 1, overflowY: 'auto', padding: '12px', boxSizing: 'border-box' }}>{children}</div>
        : <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>{children}</div>}
    </aside>
  );
}

/**
 * The sheets tab: the list, or one sheet open. Which one is open belongs to
 * the table panel, which remembers it for the wave.
 */
export function SheetsTab({ wave, table, names, currentUser, fetchAPI, e2ee, isMobile, showToast, onRoll, openId, setOpenId, targeting }) {
  if (openId) {
    return (
      <OpenSheet
        key={openId} sheetId={openId} wave={wave} table={table} names={names || {}} fetchAPI={fetchAPI} e2ee={e2ee} isMobile={isMobile}
        showToast={showToast} onRoll={onRoll} onBack={() => setOpenId(null)} currentUser={currentUser} targeting={targeting}
      />
    );
  }
  return (
    <SheetList wave={wave} table={table} names={names || {}} fetchAPI={fetchAPI} e2ee={e2ee} showToast={showToast}
      currentUser={currentUser} onOpen={setOpenId} />
  );
}

function SheetList({ wave, table, names, fetchAPI, e2ee, showToast, currentUser, onOpen }) {
  const [rows, setRows] = useState(null);
  const [error, setError] = useState(null);
  const [creating, setCreating] = useState(false);
  const fileRef = useRef(null);
  const e2eeRef = useRef(e2ee);
  e2eeRef.current = e2ee;

  const load = useCallback(async () => {
    try {
      const sheets = await listSheets(fetchAPI, wave.id);
      const opened = await Promise.all(sheets.map(async (s) => {
        try { const d = await openSheet(e2eeRef.current, wave.id, s); return { ...s, name: d.name, summary: summary(d) }; }
        catch (err) { return { ...s, name: null, locked: !!err.locked }; }
      }));
      setRows(opened); setError(null);
    } catch (err) { setError(err.message || 'Could not load sheets'); }
  }, [fetchAPI, wave.id, e2ee?.isUnlocked]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { load(); }, [load]);
  useEffect(() => onSheetUpdated(({ waveId }) => { if (waveId === wave.id) load(); }), [wave.id, load]);

  const importJson = async (file) => {
    try {
      if (file.size > 120 * 1024) throw new Error('That file is too large for a sheet');
      const parsed = JSON.parse(await file.text());
      const data = parsed?.sheet && parsed?.system ? parsed.sheet : parsed;
      const system = parsed?.system || data?.system;
      if (!data || typeof data !== 'object' || !(isDnd5e(system) || system === 'generic')) throw new Error('That isn\'t a Cortex character sheet');
      const sheet = await createSheet(fetchAPI, e2ee, wave, { system, visibility: 'table', data: { ...(system === 'generic' ? blankGenericSheet() : blankSheet('', system)), ...data, system } });
      showToast?.('Sheet imported', 'success');
      onOpen(sheet.id);
    } catch (err) { showToast?.(err.message || 'Could not import that sheet', 'error'); }
  };

  const mine = (rows || []).filter(r => r.ownerId === currentUser?.id);
  const others = (rows || []).filter(r => r.ownerId !== currentUser?.id);
  const row = (r) => (
    <button key={r.id} type="button" onClick={() => onOpen(r.id)}
      style={{ ...box, display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: '2px', width: '100%', cursor: 'pointer', textAlign: 'left', color: 'var(--text-primary)', fontFamily: 'monospace' }}>
      <span style={{ fontSize: '0.95rem' }}>{r.name ? plainText(r.name) || 'Unnamed' : (r.locked ? '🔒 Unlock encryption to read' : 'Can\'t be read')}</span>
      <span style={{ color: 'var(--text-dim)', fontSize: '0.72rem' }}>
        {r.summary ? `${r.summary} · ` : ''}{r.ownerId === currentUser?.id ? 'you' : (names[r.ownerId] || 'someone')}
        {r.visibility === 'gm' ? ' · GMs only' : ''}
      </span>
    </button>
  );

  return (
    <>
      {error && <div style={{ color: 'var(--accent-orange)', marginBottom: '8px' }}>{error}</div>}
      {!rows && !error && <div style={{ color: 'var(--text-dim)' }}>Loading…</div>}
      {rows && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
          <div style={labelStyle}>YOURS</div>
          {mine.length ? mine.map(row) : <div style={{ color: 'var(--text-dim)', fontSize: '0.8rem' }}>You have no sheet at this table yet.</div>}
          {creating
            ? <NewSheet table={table} wave={wave} names={names} currentUser={currentUser} fetchAPI={fetchAPI} e2ee={e2ee} showToast={showToast} onDone={(id) => { setCreating(false); if (id) onOpen(id); }} />
            : (
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                <button type="button" onClick={() => setCreating(true)} style={btn(true)}>+ New sheet</button>
                <button type="button" onClick={() => fileRef.current?.click()} style={btn()}>Import JSON</button>
                <input ref={fileRef} type="file" accept="application/json,.json" style={{ display: 'none' }}
                  onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) importJson(f); }} />
              </div>
            )}
          {others.length > 0 && <div style={{ ...labelStyle, marginTop: '10px' }}>{table.isGm ? 'EVERYONE ELSE' : 'OTHERS AT THE TABLE'}</div>}
          {others.map(row)}
          {wave.encrypted && <div style={{ color: 'var(--text-dim)', fontSize: '0.7rem', marginTop: '10px' }}>🔒 Sheets in this wave are end-to-end encrypted; the server can't read them.</div>}
        </div>
      )}
    </>
  );
}

function summary(d) {
  if (isDnd5e(d?.system)) {
    const classes = (d.classes || []).map(c => `${c.name} ${c.level}`).join(' / ');
    return [d.species, classes].filter(Boolean).join(' ');
  }
  return SYSTEM_LABELS.generic;
}

function NewSheet({ table, wave, names, currentUser, fetchAPI, e2ee, showToast, onDone }) {
  const [name, setName] = useState('');
  // A GM can make a character for a player (v2.169.0): made as the GM's, then given.
  const [player, setPlayer] = useState(currentUser?.id || '');
  const [system, setSystem] = useState(SYSTEM_LABELS[table.system] ? table.system : 'dnd5e-2024');
  const [visibility, setVisibility] = useState('table');
  const [preset, setPreset] = useState('blank');
  const [busy, setBusy] = useState(false);
  const create = async () => {
    setBusy(true);
    try {
      const data = system === 'generic' ? blankGenericSheet(name.trim(), preset) : blankSheet(name.trim(), system);
      const sheet = await createSheet(fetchAPI, e2ee, wave, { system, visibility, data });
      if (table.isGm && player && player !== currentUser?.id) {
        try { await assignSheet(fetchAPI, e2ee, wave, sheet.id, player); }
        catch (err) { showToast?.(`Made, but not given: ${err.message || 'try Give to a player'}`, 'error'); }
      }
      onDone(sheet.id);
    } catch (err) { showToast?.(err.message || 'Could not make the sheet', 'error'); setBusy(false); }
  };
  return (
    <div style={{ ...box, display: 'flex', flexDirection: 'column', gap: '8px' }}>
      <div><div style={labelStyle}>CHARACTER NAME</div>
        <input autoFocus value={name} onChange={(e) => setName(e.target.value.slice(0, 60))} style={inputStyle} aria-label="Character name" /></div>
      {table.isGm && (
        <div><div style={labelStyle}>WHO PLAYS IT</div>
          <PlayerSelect names={names} value={player} onChange={setPlayer} meId={currentUser?.id} /></div>
      )}
      <div><div style={labelStyle}>GAME</div>
        <select value={system} onChange={(e) => setSystem(e.target.value)} style={inputStyle} aria-label="Game">
          {Object.entries(SYSTEM_LABELS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
        </select></div>
      {system === 'generic' && (
        <div><div style={labelStyle}>START FROM</div>
          <select value={preset} onChange={(e) => setPreset(e.target.value)} style={inputStyle} aria-label="Start from">
            {Object.entries(GENERIC_PRESETS).map(([k, p]) => <option key={k} value={k}>{p.label}</option>)}
          </select></div>
      )}
      <div><div style={labelStyle}>WHO CAN SEE IT</div>
        <select value={visibility} onChange={(e) => setVisibility(e.target.value)} style={inputStyle} aria-label="Who can see it">
          {Object.entries(VIS_LABELS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
        </select></div>
      <div style={{ display: 'flex', gap: '6px' }}>
        <button type="button" disabled={busy} onClick={create} style={btn(true)}>{busy ? 'Making…' : 'Make sheet'}</button>
        <button type="button" onClick={() => onDone(null)} style={btn()}>Cancel</button>
      </div>
    </div>
  );
}

function OpenSheet({ sheetId, wave, table, names, fetchAPI, e2ee, isMobile, showToast, onRoll, onBack, currentUser, targeting }) {
  const { meta, data, error, saving, change } = useSheet({ fetchAPI, e2ee, wave, sheetId });
  const [menu, setMenu] = useState(false);
  const [giving, setGiving] = useState(null); // the person picked in "Give to a player"
  const [givingBusy, setGivingBusy] = useState(false);
  const [last, setLast] = useState(null);
  const lastTimer = useRef(null);
  useEffect(() => () => clearTimeout(lastTimer.current), []);

  // An attack or damage roll goes at the target, if one is chosen (v2.172.0).
  const roll = useCallback(async (expression, label, kind, damageType) => {
    const aimed = kind && targeting ? targeting.aim(kind, label, sheetId, damageType) : { label };
    const r = await onRoll({ expression, ...aimed });
    if (r) {
      setLast({ label: aimed.label, roll: r });
      clearTimeout(lastTimer.current);
      lastTimer.current = setTimeout(() => setLast(null), 8000);
    }
    return r;
  }, [onRoll, targeting, sheetId]);

  // Saving throws (v2.177.0): this character's saves still to make, and a
  // save spell cast at targets in the running encounter.
  const encounter = targeting?.encounter || null;
  const effects = useEffects({ fetchAPI, e2ee, wave, encounterId: encounter?.id || null });
  const [casting, setCasting] = useState(null);
  const mine = (encounter?.data?.combatants || []).find(c => c.sheetId === sheetId) || null;
  const sendRoll = useCallback(({ expression, label, ref }) => onRoll({ expression, label, ref }), [onRoll]);

  const exportJson = () => {
    const blob = new Blob([JSON.stringify({ format: 'cortex-sheet', version: 1, system: meta.system, sheet: data }, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${(data.name || 'character').replace(/[^A-Za-z0-9 _-]/g, '').trim() || 'character'}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };

  const setVisibility = async (visibility) => {
    setMenu(false);
    change(() => {}, { now: true, visibility });
  };

  const remove = async () => {
    setMenu(false);
    if (!window.confirm(`Delete ${data?.name || 'this sheet'}? This can't be undone.`)) return;
    try { await deleteSheet(fetchAPI, wave.id, sheetId); onBack(); } catch (err) { showToast?.(err.message || 'Could not delete', 'error'); }
  };

  const give = async () => {
    if (!giving || giving === meta?.ownerId) { setGiving(null); return; }
    setGivingBusy(true);
    try {
      await assignSheet(fetchAPI, e2ee, wave, sheetId, giving);
      showToast?.(`${plainText(data?.name || '') || 'The sheet'} is now ${names[giving] || 'theirs'}'s`, 'success');
      setGiving(null);
    } catch (err) { showToast?.(err.message || 'Could not give the sheet', 'error'); }
    finally { setGivingBusy(false); }
  };

  const title = data ? (plainText(data.name || '') || 'Unnamed') : 'Character sheet';
  const owner = meta && meta.ownerId !== currentUser?.id ? names[meta.ownerId] : null;
  return (
    <>
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px' }}>
        <button type="button" onClick={onBack} aria-label="All sheets" style={btn()}>◀</button>
        <div style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--accent-amber)', fontSize: '0.95rem' }}>{title}</div>
      {meta && (
        <span style={{ position: 'relative' }}>
          {saving && <span style={{ color: 'var(--text-dim)', fontSize: '0.7rem', marginRight: '6px' }}>saving…</span>}
          <button type="button" onClick={() => setMenu(m => !m)} aria-label="Sheet menu" aria-expanded={menu} style={btn()}>⋮</button>
          {menu && (
            <div role="menu" style={{ position: 'absolute', right: 0, top: '110%', zIndex: 5, background: 'var(--bg-elevated)', border: '1px solid var(--border-primary)', minWidth: '210px' }}>
              <MenuItem onClick={() => { setMenu(false); exportJson(); }}>Export JSON</MenuItem>
              {table.isGm && <MenuItem onClick={() => { setMenu(false); setGiving(meta.ownerId); }}>Give to a player…</MenuItem>}
              {meta.isOwner && Object.entries(VIS_LABELS).map(([k, l]) => (
                <MenuItem key={k} onClick={() => setVisibility(k)}>{meta.visibility === k ? '● ' : '○ '}{l}</MenuItem>
              ))}
              {meta.canEdit && <MenuItem onClick={remove} danger>Delete sheet</MenuItem>}
            </div>
          )}
        </span>
      )}
      </div>
      {giving && meta && (
        <div style={{ ...box, display: 'flex', flexDirection: 'column', gap: '8px', marginBottom: '8px', borderColor: 'var(--accent-purple)' }}>
          <div style={labelStyle}>GIVE THIS CHARACTER TO</div>
          <PlayerSelect names={names} value={giving} onChange={setGiving} meId={currentUser?.id} />
          <div style={{ color: 'var(--text-dim)', fontSize: '0.72rem' }}>They'll own it: they can change it and choose who sees it, and move its tokens on the map. GMs can still change it.</div>
          <div style={{ display: 'flex', gap: '6px' }}>
            <button type="button" disabled={givingBusy || giving === meta.ownerId} onClick={give} style={btn(true)}>{givingBusy ? 'Giving…' : 'Give'}</button>
            <button type="button" onClick={() => setGiving(null)} style={btn()}>Cancel</button>
          </div>
        </div>
      )}
      {owner && <div style={{ color: 'var(--text-dim)', fontSize: '0.72rem', marginBottom: '6px' }}>{owner}'s character{meta.canEdit ? ' · you can change it as GM' : ''}</div>}
      {error === 'locked' && <div style={{ color: 'var(--text-dim)' }}>🔒 Unlock encryption to read this sheet.</div>}
      {error && error !== 'locked' && <div style={{ color: 'var(--accent-orange)', marginBottom: '8px' }}>{error}</div>}
      {!data && !error && <div style={{ color: 'var(--text-dim)' }}>Loading…</div>}
      {data && isDnd5e(meta.system) && targeting?.encounter && <TargetBar targeting={targeting} />}
      {data && encounter && (
        <PendingSaves effects={effects.effects} rolls={effects.rolls} combatants={encounter.data?.combatants} me={currentUser?.id} gms={table?.gms || []}
          sheetFor={() => data} roll={sendRoll} only={(c) => c.sheetId === sheetId} />
      )}
      {data && encounter && casting && (
        <EffectForm key={casting.createdAt} initial={casting} combatants={encounter.data?.combatants || []}
          onCancel={() => setCasting(null)}
          onCreate={async (x) => {
            try {
              await startEffect({ fetchAPI, e2ee, wave, data: x, rollDamage: (expression, label, ref) => sendRoll({ expression, label: `${plainText(data.name || '')}: ${label}`, ref }) });
              setCasting(null);
            } catch (err) { showToast?.(err.message || 'Could not cast it', 'error'); }
          }} />
      )}
      {data && isDnd5e(meta.system) && <Dnd5eSheet data={data} canEdit={meta.canEdit} change={change} roll={roll} isMobile={isMobile}
        onSaveSpell={encounter && meta.canEdit ? (spec) => setCasting({
          schema: 1, encounterId: encounter.id, by: mine?.id || null, damageType: '', ...spec,
          targets: targeting?.target ? [targeting.target.id] : [], createdAt: new Date().toISOString(),
        }) : undefined} />}
      {data && meta.system === 'generic' && <GenericSheet data={data} canEdit={meta.canEdit} change={change} roll={roll} showToast={showToast} />}
      {last && (
        <div role="status" style={{ position: 'sticky', bottom: 0, marginTop: '10px', ...box, borderColor: 'var(--accent-amber)', display: 'flex', gap: '10px', alignItems: 'baseline' }}>
          <span style={{ fontSize: '1.4rem', color: 'var(--accent-amber)', fontWeight: 700 }}>{last.roll.hidden ? '?' : last.roll.total}</span>
          <span style={{ color: 'var(--text-secondary)', fontSize: '0.78rem', minWidth: 0 }}>{plainText(last.label)} · {last.roll.expression}</span>
        </div>
      )}
    </>
  );
}

/**
 * What the sheet's attacks and damage are aimed at (v2.172.0): anyone in the
 * running encounter. Also chosen by tapping a token on the map. The GM's
 * device works out hit or miss; nothing here knows a monster's AC.
 */
export function TargetBar({ targeting }) {
  const { encounter, target, setTarget } = targeting;
  const list = encounter?.data?.combatants || [];
  return (
    <div style={{ display: 'flex', gap: '6px', alignItems: 'center', marginBottom: '8px' }}>
      <span aria-hidden="true" style={{ color: target ? '#e4572e' : 'var(--text-dim)' }}>🎯</span>
      <select aria-label="Target" value={target?.id || ''} onChange={(e) => setTarget(e.target.value || null)}
        style={{ ...inputStyle, flex: 1, borderColor: target ? '#e4572e' : undefined }}>
        <option value="">No target: rolls aren't aimed</option>
        {list.map(c => <option key={c.id} value={c.id}>{plainText(c.name || '')}{c.status === 'down' ? ' (Down)' : ''}</option>)}
      </select>
      {target && <button type="button" onClick={() => setTarget(null)} aria-label="No target" style={{ ...btn(), padding: '4px 10px' }}>✕</button>}
    </div>
  );
}

/** Everyone in the wave, by name; you first. */
function PlayerSelect({ names, value, onChange, meId }) {
  const people = Object.entries(names || {}).filter(([id]) => id !== meId).sort((a, b) => a[1].localeCompare(b[1]));
  return (
    <select value={value || ''} onChange={(e) => onChange(e.target.value)} style={inputStyle} aria-label="Player">
      {meId && <option value={meId}>Me</option>}
      {people.map(([id, n]) => <option key={id} value={id}>{n || id}</option>)}
    </select>
  );
}

const MenuItem = ({ onClick, children, danger }) => (
  <button type="button" role="menuitem" onClick={onClick}
    style={{ display: 'block', width: '100%', textAlign: 'left', padding: '10px 12px', background: 'transparent', border: 'none', color: danger ? 'var(--accent-orange)' : 'var(--text-primary)', fontFamily: 'monospace', fontSize: '0.8rem', cursor: 'pointer' }}>
    {children}
  </button>
);
