import React, { useCallback, useEffect, useRef, useState } from 'react';
import { listTableDocs, createTableDoc, deleteTableDoc, onTableDocUpdated, useTableDoc, resealGmDocs, useRunningEncounter } from '../../utils/tableDocs.js';
import { targetRef, initiativeRef, unrolledFor } from '../../ttrpg/encounter.js';
import { plainText } from '../../utils/plainText.js';
import { btn, labelStyle, inputStyle, box, Field } from './sheetUi.jsx';
import { Frame, SheetsTab } from './SheetsPanel.jsx';
import { EncounterTab } from './EncounterView.jsx';
import { MonsterLibrary } from './MonsterViews.jsx';
import { MapTab } from './MapPanel.jsx';

/**
 * The table panel (v2.169.0): everything at a table in one place, a tab each:
 * the character sheets, the encounter, the map, and the handouts (GMs also
 * get their monsters, and see the handouts as their notes). Until v2.169.0
 * the sheets and the GM screen were two panels, opening one closed the other
 * and each opened at its start, so a player going between the map and their
 * sheet took three or four taps every round.
 *
 * Every tab stays mounted once visited, so switching keeps where it was: the
 * open sheet, the map's zoom, the scroll. The last tab and the open sheet are
 * remembered on this device for each wave.
 *
 * The sheet beside the map (v2.170.0): on the Map tab, the open sheet shows
 * too, so a player doesn't leave the map to take damage or roll. With room
 * (a wide screen) it's a column beside the map; otherwise a drawer over the
 * bottom of the map, which shows the top of the sheet (HP, AC, initiative)
 * and opens to the whole sheet. It's the same sheet pane, moved, so it's
 * never loaded twice. 📜 in the header turns it on and off, remembered.
 * On a phone that leaves about 250 pixels of map on a 390×844 screen.
 *
 * The GM screen (v2.160.0, docs/ttrpg/README.md phase 3): the server decides
 * who reads what; this only lays it out.
 */
const PLAYER_TABS = [['sheet', 'Character'], ['encounter', 'Encounter'], ['map', 'Map'], ['notes', 'Handouts']];
const GM_TABS = [['sheet', 'Sheets'], ['encounter', 'Encounter'], ['map', 'Map'], ['monsters', 'Monsters'], ['notes', 'Notes']];

// Per person as well as per wave: two people sharing a device each come back to their own sheet.
// The sheet beside the map: a column this wide when the screen has room for
// it and a map, else a drawer this tall when folded (its name, HP and AC).
const SIDE_WIDTH = 440;
const DRAWER_HEIGHT = 285;
const roomFor = (isMobile) => !isMobile && typeof window !== 'undefined' && window.innerWidth >= 1150;

const PLACE_KEY = (userId, waveId) => `cortex-table-panel:${userId || ''}:${waveId}`;
function readTablePlace(userId, waveId) {
  try { const v = JSON.parse(localStorage.getItem(PLACE_KEY(userId, waveId)) || 'null'); return v && typeof v === 'object' ? v : {}; } catch { return {}; }
}
function writeTablePlace(userId, waveId, place) {
  try { localStorage.setItem(PLACE_KEY(userId, waveId), JSON.stringify(place)); } catch { /* private mode: not remembered */ }
}

/**
 * `request` asks for a tab ({ tab, n }: n changes on every ask, so asking for
 * the same tab twice still switches to it). 'other' means the last tab that
 * isn't the sheets.
 */
export default function TablePanel(props) {
  const { wave, table, isMobile, onClose, request, onSheetRoll, currentUser } = props;
  const me = currentUser?.id;
  const isGm = !!table.isGm;
  const tabs = isGm ? GM_TABS : PLAYER_TABS;
  const valid = (k) => tabs.some(([t]) => t === k);
  const pick = (want, place) => {
    if (want === 'other') return valid(place.other) ? place.other : 'encounter';
    if (valid(want)) return want;
    return valid(place.tab) ? place.tab : 'sheet';
  };
  const [place, setPlace] = useState(() => readTablePlace(me, wave.id));
  const [tab, setTabState] = useState(() => pick(request?.tab, place));
  const [seen, setSeen] = useState(() => new Set([tab]));
  const remember = (next) => setPlace(p => { const v = { ...p, ...next }; writeTablePlace(me, wave.id, v); return v; });
  const setTab = (k) => {
    setTabState(k);
    setSeen(s => (s.has(k) ? s : new Set([...s, k])));
    remember(k === 'sheet' ? { tab: k } : { tab: k, other: k });
  };
  useEffect(() => { if (request) setTab(pick(request.tab, readTablePlace(me, wave.id))); }, [request?.n]); // eslint-disable-line react-hooks/exhaustive-deps
  // Brought to a map by the GM (v2.174.0): { mapId, view } ride on the request.
  const arriveOf = (r) => (r?.mapId ? { mapId: r.mapId, view: r.view || null, n: r.n } : null);
  const [arrive, setArrive] = useState(() => arriveOf(request));
  useEffect(() => { if (request?.mapId) setArrive(arriveOf(request)); }, [request?.n]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (!valid(tab)) setTab('sheet'); }, [isGm]); // eslint-disable-line react-hooks/exhaustive-deps

  // The GM's own rolls from stat blocks: for the GMs (dice shown, result hidden) or for everyone.
  const [gmRollVisibility, setGmRollVisibility] = useState('gm');

  // Targeting (v2.172.0): one target on this device, someone in the running
  // encounter, chosen on the sheet, the map or the GM's encounter view.
  // Attack and damage rolls carry it in their ref; the GM's device resolves them.
  const running = useRunningEncounter({ fetchAPI: props.fetchAPI, e2ee: props.e2ee, wave });
  const [aim, setAim] = useState(null); // { encounterId, combatantId }
  const target = running?.data?.active && aim?.encounterId === running.id
    ? (running.data.combatants || []).find(c => c.id === aim.combatantId) || null : null;
  const targeting = running?.data?.active ? {
    encounter: running,
    target,
    setTarget: (combatantId) => setAim(combatantId ? { encounterId: running.id, combatantId } : null),
    // An initiative roll from a sheet counts for that sheet's place in the
    // running encounter, if it hasn't one yet (v2.173.0).
    aim: (kind, label, sheetId = null, damageType = null) => {
      if (kind === 'initiative') {
        const c = unrolledFor(running.data, me, sheetId);
        return c ? { label, ref: initiativeRef(running.id, c.id) } : { label };
      }
      return target
        ? { label: `${label} → ${plainText(target.name || '')}`, ref: targetRef(kind, running.id, target.id, damageType) }
        : { label };
    },
  } : null;
  const shared = { ...props, isGm, gmRollVisibility, targeting };
  const gmKey = useGmKey({ ...props, isGm });

  // The sheet beside the map. On by default for players with a sheet open;
  // GMs, who open others' sheets to look, turn it on themselves.
  const [roomy, setRoomy] = useState(() => roomFor(isMobile));
  useEffect(() => {
    const on = () => setRoomy(roomFor(isMobile));
    on(); window.addEventListener('resize', on);
    return () => window.removeEventListener('resize', on);
  }, [isMobile]);
  // What goes beside it: the sheet, or (v2.173.0) the encounter, so a GM can
  // run the monsters' turns (their stat blocks, aimed at whoever is tapped on
  // the map) and see the hits come in without leaving the map.
  const besideWanted = place.beside ?? !isGm;
  const besideKind = place.besideWhat === 'encounter' ? 'encounter' : 'sheet';
  const beside = tab === 'map' && besideWanted && (besideKind === 'encounter' || !!place.sheetId);
  const mode = !beside ? null : roomy ? 'side' : 'drawer';
  const [drawerUp, setDrawerUp] = useState(false);
  const besideRef = useRef(null);
  useEffect(() => { if (beside) setSeen(s => (s.has(besideKind) ? s : new Set([...s, besideKind]))); }, [beside, besideKind]);
  // Folded, the drawer shows the top of what's in it, whatever was scrolled to.
  useEffect(() => { if (mode === 'drawer' && !drawerUp && besideRef.current) besideRef.current.scrollTop = 0; }, [mode, drawerUp, besideKind]);
  const toggleBeside = (kind) => {
    if (beside && besideKind === kind) { remember({ beside: false }); return; }
    remember({ beside: true, besideWhat: kind });
    if (kind === 'sheet' && !place.sheetId) setTab('sheet'); // pick one first; it shows beside the map from then on
  };

  const pane = (k, children) => {
    const isBeside = k === besideKind && !!mode;
    const shown = tab === k || isBeside;
    const style = { flex: 1, minHeight: 0, overflowY: 'auto', padding: '0 12px 12px', boxSizing: 'border-box', display: shown ? 'block' : 'none' };
    if (isBeside && mode === 'side') Object.assign(style, { flex: `0 0 ${SIDE_WIDTH}px`, order: 2, borderLeft: '1px solid var(--border-secondary)' });
    if (isBeside && mode === 'drawer') {
      Object.assign(style, {
        position: 'absolute', left: 0, right: 0, bottom: 0, zIndex: 2, height: drawerUp ? '75%' : `${DRAWER_HEIGHT}px`,
        overflowY: drawerUp ? 'auto' : 'hidden', background: 'var(--bg-surface)',
        borderTop: '2px solid var(--accent-purple)', boxShadow: '0 -8px 24px rgba(0,0,0,0.5)',
      });
    }
    if (k === 'map' && mode === 'drawer') style.paddingBottom = `${DRAWER_HEIGHT + 12}px`;
    return seen.has(k) && (
      <div key={k} ref={isBeside ? besideRef : undefined} role="tabpanel" id={`table-tab-${k}`} aria-labelledby={`table-tabbtn-${k}`} hidden={!shown}
        {...(isBeside ? { 'aria-label': k === 'sheet' ? 'Your sheet, beside the map' : 'The encounter, beside the map' } : {})} style={style}>
        {isBeside && mode === 'drawer' && (
          // A slim bar, so the folded drawer still reaches HP, AC and initiative. 📜 turns it off.
          <button type="button" aria-expanded={drawerUp} onClick={() => setDrawerUp(u => !u)}
            style={{ position: 'sticky', top: 0, zIndex: 3, display: 'block', width: 'calc(100% + 24px)', margin: '0 -12px 6px', padding: '3px 0', minHeight: '24px', background: 'var(--bg-elevated)', border: 'none', borderBottom: '1px solid var(--border-secondary)', color: 'var(--text-secondary)', fontFamily: 'monospace', fontSize: '0.7rem', cursor: 'pointer' }}>
            {drawerUp ? '▼ back to the map' : k === 'sheet' ? '▲ the whole sheet' : '▲ the whole encounter'}
          </button>
        )}
        {k !== 'sheet' && isGm && !isBeside && <GmKeyBanner gmKey={gmKey} names={props.names || {}} currentUser={props.currentUser} />}
        {children}
      </div>
    );
  };
  return (
    <Frame isMobile={isMobile} onClose={onClose} title={isGm ? 'GM screen' : 'Table'} label="Close the table" scroll={false}
      wide={mode === 'side' ? 'min(1360px, 100vw)' : tab === 'map'}
      right={(
        <>
          {tab === 'map' && [['sheet', '📜', 'a sheet'], ['encounter', '⚔', 'the encounter']].map(([kind, icon, what]) => {
            const on = beside && besideKind === kind;
            const label = on ? `Hide ${what === 'a sheet' ? 'the sheet' : what} beside the map` : `Show ${what} beside the map`;
            return <button key={kind} type="button" onClick={() => toggleBeside(kind)} aria-pressed={on} aria-label={label} title={label} style={{ ...btn(on), padding: '4px 8px' }}>{icon}</button>;
          })}
          {isGm && tab !== 'sheet' && (
            <select aria-label="Who sees the GM's rolls" value={gmRollVisibility} onChange={(e) => setGmRollVisibility(e.target.value)} style={{ ...inputStyle, width: 'auto', fontSize: '0.72rem', padding: '4px' }}>
              <option value="gm">My rolls: hidden</option>
              <option value="gm_secret">My rolls: secret</option>
              <option value="public">My rolls: public</option>
            </select>
          )}
        </>
      )}>
      <div role="tablist" aria-label="Table" style={{ display: 'flex', gap: '4px', padding: '10px 12px', overflowX: 'auto', flexShrink: 0 }}>
        {tabs.map(([k, l]) => (
          <button key={k} id={`table-tabbtn-${k}`} role="tab" aria-selected={tab === k} aria-controls={`table-tab-${k}`} type="button" onClick={() => setTab(k)}
            style={{ ...btn(tab === k), flex: '1 0 auto', ...(isMobile ? { padding: '6px 6px', fontSize: '0.72rem' } : {}) }}>{l}</button>
        ))}
      </div>
      <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: mode === 'side' ? 'row' : 'column', position: 'relative' }}>
      {pane('sheet', (
        <SheetsTab {...props} targeting={targeting} onRoll={onSheetRoll} openId={place.sheetId || null} setOpenId={(id) => remember({ sheetId: id || null })} />
      ))}
      {pane('encounter', <EncounterTab {...shared} />)}
      {pane('map', <MapTab {...shared} arrive={arrive} mapHeight={mode === 'drawer' ? `max(200px, calc(100dvh - ${DRAWER_HEIGHT + 300}px))` : undefined} />)}
      {isGm && pane('monsters', (
        <MonsterLibrary {...shared} roll={(expression, label, kind, damageType) => props.roll({ expression, visibility: gmRollVisibility, ...(kind && targeting ? targeting.aim(kind, label, null, damageType) : { label }) })} />
      ))}
      {pane('notes', <Notes {...shared} />)}
      </div>
    </Frame>
  );
}

/**
 * The GM key (v2.162.0), on a GM's device: make it the first time, make the
 * next version when someone holding it is no longer a GM here, seal again
 * what isn't sealed with the current one, and offer to share it with a GM
 * who lacks it. Sharing is a GM's choice, never automatic, so a GM the server
 * invented doesn't get it without a person agreeing.
 */
function useGmKey({ wave, isGm, e2ee, fetchAPI, showToast }) {
  const [state, setState] = useState({ phase: 'loading' });
  const busy = useRef(false);
  const e2eeRef = useRef(e2ee); e2eeRef.current = e2ee;
  const check = useCallback(async () => {
    if (!isGm || busy.current) return;
    const e = e2eeRef.current;
    if (!e?.isUnlocked) { setState({ phase: 'locked' }); return; }
    busy.current = true;
    try {
      let s = await e.loadGmKeys(wave.id, { fresh: true });
      const holdCurrent = s.version > 0 && s.keys.has(s.version);
      // `lost`: no GM here has it any more, so there is nobody to wait for (v2.185.10).
      if (s.version === 0 || s.lost || (s.needsRotation && holdCurrent)) {
        s = await e.rotateGmKey(wave.id);
        await resealGmDocs(fetchAPI, e, wave, s.version);
      } else if (holdCurrent) {
        await resealGmDocs(fetchAPI, e, wave, s.version);
      }
      setState({ phase: s.keys.has(s.version) ? 'ready' : 'waiting', ...s });
    } catch (err) {
      setState({ phase: 'error', error: err.code === 'GM_NO_KEYS' ? 'A GM has no verified encryption keys yet, so the GM key can\'t be made. They need to set up encryption.' : (err.message || 'The GM key is not available') });
    } finally { busy.current = false; }
  }, [isGm, wave, fetchAPI, e2ee?.isUnlocked]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { check(); }, [check]);
  useEffect(() => {
    const again = (ev) => { if (ev.detail?.waveId === wave.id) check(); };
    window.addEventListener('cortex:table-gm-key', again);
    window.addEventListener('cortex:wave-table-updated', again);
    return () => { window.removeEventListener('cortex:table-gm-key', again); window.removeEventListener('cortex:wave-table-updated', again); };
  }, [wave.id, check]);
  const share = async (userId) => {
    try { await e2eeRef.current.grantGmKey(wave.id, userId); showToast?.('GM key shared', 'success'); check(); }
    catch (err) { showToast?.(err.code === 'GM_NO_KEYS' ? 'They have no verified encryption keys yet' : (err.message || 'Could not share the GM key'), 'error'); }
  };
  return { ...state, share, retry: check };
}

function GmKeyBanner({ gmKey, names, currentUser }) {
  const note = { ...box, fontSize: '0.75rem', marginBottom: '8px' };
  if (gmKey.phase === 'loading') return <div style={{ ...note, color: 'var(--text-dim)' }}>Getting the GM key…</div>;
  if (gmKey.phase === 'locked') return <div style={{ ...note, color: 'var(--text-dim)' }}>🔒 Unlock encryption to use the GM-only parts of this screen.</div>;
  if (gmKey.phase === 'error') return <div style={{ ...note, color: 'var(--accent-orange)' }}>{gmKey.error} <button type="button" onClick={gmKey.retry} style={{ ...btn(), minHeight: '26px', padding: '1px 8px' }}>Try again</button></div>;
  if (gmKey.phase === 'waiting') return <div style={{ ...note, color: 'var(--accent-amber)' }}>🔑 Another GM has to share the GM key with you before you can see monster HP, stat blocks and GM notes. They'll be asked when they open the GM screen.</div>;
  const others = (gmKey.missing || []).filter(id => id !== currentUser?.id);
  return (
    <>
      {others.map(id => (
        <div key={id} style={{ ...note, color: 'var(--accent-amber)', display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
          <span style={{ flex: 1 }}>🔑 {names[id] || 'A GM'} is a GM here but doesn't have the GM key yet.</span>
          <button type="button" onClick={() => gmKey.share(id)} style={{ ...btn(true), minHeight: '28px', padding: '2px 10px' }}>Share it</button>
        </div>
      ))}
      <div style={{ color: 'var(--text-dim)', fontSize: '0.68rem', marginBottom: '6px' }}>🔑 Monster HP, stat blocks and GM notes are sealed with the GM key: only the GMs' devices can open them.</div>
    </>
  );
}

function Notes({ wave, isGm, fetchAPI, e2ee, showToast, onShare }) {
  const [list, setList] = useState(null);
  const [openId, setOpenId] = useState(null);
  const [title, setTitle] = useState('');
  const e2eeRef = useRef(e2ee); e2eeRef.current = e2ee;
  const load = useCallback(async () => {
    try { setList(await listTableDocs(fetchAPI, e2eeRef.current, wave.id, 'note')); } catch { setList([]); }
  }, [fetchAPI, wave.id, e2ee?.isUnlocked]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { load(); }, [load]);
  useEffect(() => onTableDocUpdated(({ waveId, kind }) => { if (waveId === wave.id && kind === 'note') load(); }), [wave.id, load]);

  const create = async () => {
    try {
      const doc = await createTableDoc(fetchAPI, e2ee, wave, { kind: 'note', audience: 'gm', data: { schema: 1, title: title.trim() || 'Note', body: '' } });
      setTitle(''); setOpenId(doc.id);
    } catch (err) { showToast?.(err.message || 'Could not make the note', 'error'); }
  };

  if (openId) return <NoteView wave={wave} docId={openId} isGm={isGm} fetchAPI={fetchAPI} e2ee={e2ee} showToast={showToast} onShare={onShare} onBack={() => { setOpenId(null); load(); }} />;
  const notes = (list || []).slice().sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
      {isGm && (
        <div style={{ display: 'flex', gap: '6px' }}>
          <input value={title} onChange={(e) => setTitle(e.target.value.slice(0, 80))} placeholder="Note title" aria-label="Note title" style={inputStyle} />
          <button type="button" onClick={create} style={{ ...btn(true), whiteSpace: 'nowrap' }}>+ New</button>
        </div>
      )}
      {isGm && <div style={{ color: 'var(--text-dim)', fontSize: '0.72rem' }}>Notes are for the GMs. Share one and it becomes a handout everyone at the table can read.</div>}
      {!list && <div style={{ color: 'var(--text-dim)' }}>Loading…</div>}
      {list && !notes.length && <div style={{ color: 'var(--text-dim)', fontSize: '0.8rem' }}>{isGm ? 'No notes yet.' : 'No handouts yet.'}</div>}
      {notes.map(n => (
        <button key={n.id} type="button" onClick={() => setOpenId(n.id)}
          style={{ ...box, textAlign: 'left', cursor: 'pointer', color: 'var(--text-primary)', fontFamily: 'monospace', display: 'flex', gap: '8px' }}>
          <span style={{ flex: 1 }}>{n.body ? plainText(n.body.title || '') || 'Note' : '🔒 Unlock encryption to read'}</span>
          {isGm && <span style={{ color: n.audience === 'table' ? 'var(--accent-green)' : 'var(--text-dim)', fontSize: '0.7rem' }}>{n.audience === 'table' ? 'SHARED' : 'GMs ONLY'}</span>}
        </button>
      ))}
    </div>
  );
}

function NoteView({ wave, docId, isGm, fetchAPI, e2ee, showToast, onShare, onBack }) {
  const { meta, data, error, saving, change } = useTableDoc({ fetchAPI, e2ee, wave, docId, kind: 'note' });
  const set = (fn) => change(fn);
  const share = (audience) => {
    if (audience === 'table' && !window.confirm('Share this note with everyone at the table? It becomes a handout.')) return;
    change(() => {}, { now: true, audience });
    if (audience === 'table') onShare?.(`📜 New handout: ${data?.title || 'Note'}`);
  };
  const remove = async () => {
    if (!window.confirm('Delete this note?')) return;
    try { await deleteTableDoc(fetchAPI, wave.id, docId); onBack(); } catch (err) { showToast?.(err.message || 'Could not delete', 'error'); }
  };
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
      <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
        <button type="button" onClick={onBack} style={btn()} aria-label="All notes">◀</button>
        <span style={{ flex: 1 }} />
        {saving && <span style={{ color: 'var(--text-dim)', fontSize: '0.7rem' }}>saving…</span>}
        {isGm && meta && (meta.audience === 'table'
          ? <button type="button" onClick={() => share('gm')} style={btn()}>Make GM-only again</button>
          : <button type="button" onClick={() => share('table')} style={btn(true)}>Share with the table</button>)}
        {isGm && <button type="button" onClick={remove} style={{ ...btn(), color: 'var(--accent-orange)' }}>Delete</button>}
      </div>
      {error && <div style={{ color: error === 'locked' ? 'var(--text-dim)' : 'var(--accent-orange)' }}>{error === 'locked' ? '🔒 Unlock encryption to read this.' : error}</div>}
      {data && (isGm ? (
        <>
          <div><div style={labelStyle}>TITLE</div><Field value={data.title} onChange={(v) => set(s => { s.title = v.slice(0, 80); })} /></div>
          <Field multiline rows={14} ariaLabel="Note" value={data.body} onChange={(v) => set(s => { s.body = v.slice(0, 50000); })} />
          {meta?.audience === 'table' && <div style={{ color: 'var(--accent-green)', fontSize: '0.72rem' }}>Shared: everyone at the table can read this.</div>}
        </>
      ) : (
        <div style={{ ...box }}>
          <div style={{ color: 'var(--accent-amber)', fontSize: '1rem', marginBottom: '8px' }}>{plainText(data.title || '')}</div>
          <div style={{ whiteSpace: 'pre-wrap', color: 'var(--text-primary)', fontFamily: 'var(--app-font, monospace)', lineHeight: 1.5 }}>{data.body}</div>
        </div>
      ))}
    </div>
  );
}
