import { useSealedDoc } from './sealedDoc.js';
import { listTableDocs, updateTableDoc } from './tableDocs.js';

/**
 * Character sheets (v2.159.0, docs/ttrpg/README.md phase 2).
 *
 * A sheet is one blob: JSON in a plain wave, sealed under the wave key in an
 * encrypted one (e2ee.encryptSheet, bound to the wave and the sheet's id).
 * The server can't merge what it can't read, so every change is a function
 * applied to the latest sheet: a write names the version it started from, and
 * if someone else wrote first the server says so, sends theirs, and the
 * pending changes are applied again on top. Two people changing HP at once
 * both count.
 */

const base = (waveId) => `/waves/${encodeURIComponent(waveId)}/sheets`;

export const newSheetId = () => `sheet-${crypto.randomUUID()}`;

async function seal(e2ee, wave, sheetId, data) {
  const text = JSON.stringify(data);
  if (!wave?.encrypted) return { data: text };
  if (!e2ee?.isUnlocked) throw new Error('Unlock encryption to change sheets in this wave');
  const sealed = await e2ee.encryptSheet(text, wave.id, sheetId);
  return { encrypted: true, data: sealed.data, nonce: sealed.nonce, keyVersion: sealed.keyVersion };
}

export async function openSheet(e2ee, waveId, sheet) {
  if (!sheet.encrypted) return JSON.parse(sheet.data);
  if (!e2ee?.isUnlocked) throw Object.assign(new Error('Unlock encryption to read this sheet'), { locked: true });
  return JSON.parse(await e2ee.decryptSheet(sheet.data, sheet.nonce, waveId, sheet.id, sheet.keyVersion));
}

export async function listSheets(fetchAPI, waveId) {
  const { sheets } = await fetchAPI(base(waveId));
  return sheets || [];
}

export async function createSheet(fetchAPI, e2ee, wave, { system, visibility, data }) {
  const id = newSheetId();
  const body = { id, system, visibility, ...(await seal(e2ee, wave, id, data)) };
  const { sheet } = await fetchAPI(base(wave.id), { method: 'POST', body });
  return sheet;
}

export async function deleteSheet(fetchAPI, waveId, sheetId) {
  await fetchAPI(`${base(waveId)}/${encodeURIComponent(sheetId)}`, { method: 'DELETE' });
}

/**
 * A GM gives a sheet to someone at the table (v2.169.0). Its tokens go with
 * it, so its player can move them; only this device can tell which tokens
 * stand for the sheet in an encrypted wave, so it names them. Then the
 * encounters that list the character are told whose turn it is to be told
 * about. A token or encounter that can't be read is left as it was.
 */
export async function assignSheet(fetchAPI, e2ee, wave, sheetId, userId) {
  const tokens = await listTableDocs(fetchAPI, e2ee, wave.id, 'token').catch(() => []);
  const tokenIds = tokens.filter(d => d.body?.sheetId === sheetId).map(d => d.id);
  const { sheet } = await fetchAPI(`${base(wave.id)}/${encodeURIComponent(sheetId)}/owner`, { method: 'POST', body: { userId, tokenIds } });
  const encounters = await listTableDocs(fetchAPI, e2ee, wave.id, 'encounter').catch(() => []);
  for (const doc of encounters) {
    if (!(doc.body?.combatants || []).some(c => c.sheetId === sheetId && c.ownerId !== userId)) continue;
    try {
      await updateTableDoc(fetchAPI, e2ee, wave, doc, (e) => {
        for (const c of e.combatants || []) if (c.sheetId === sheetId) c.ownerId = userId;
      });
    } catch { /* the sheet is theirs; the encounter shows the old name until a GM edits it */ }
  }
  return sheet;
}

/**
 * Change a sheet without holding it open (v2.172.0: the GM applies damage
 * from a targeted roll). `mutate` is applied to the latest; if someone wrote
 * first, to theirs. Returns the stored sheet.
 */
export async function updateSheet(fetchAPI, e2ee, wave, sheetId, mutate) {
  let { sheet } = await fetchAPI(`${base(wave.id)}/${encodeURIComponent(sheetId)}`);
  for (let attempt = 0; attempt < 4; attempt++) {
    const data = await openSheet(e2ee, wave.id, sheet);
    mutate(data);
    try {
      const res = await fetchAPI(`${base(wave.id)}/${encodeURIComponent(sheetId)}`, {
        method: 'PUT', body: { baseVersion: sheet.version, ...(await seal(e2ee, wave, sheetId, data)) },
      });
      return res.sheet;
    } catch (err) {
      if (err.data?.code === 'SHEET_CONFLICT' && err.data.sheet) { sheet = err.data.sheet; continue; }
      throw err;
    }
  }
  throw new Error('It kept changing; try again');
}

/** Only the id comes over the socket; the sheet is read again. */
export function onSheetUpdated(handler) {
  const listener = (e) => handler(e.detail || {});
  window.addEventListener('cortex:sheet-updated', listener);
  return () => window.removeEventListener('cortex:sheet-updated', listener);
}

/** One open sheet: see useSealedDoc. `change(fn, { visibility })` also changes who sees it (its owner only). */
export function useSheet({ fetchAPI, e2ee, wave, sheetId }) {
  return useSealedDoc({
    fetchAPI, e2ee, id: sheetId,
    url: `${base(wave.id)}/${encodeURIComponent(sheetId)}`,
    key: 'sheet', conflictCode: 'SHEET_CONFLICT', field: 'visibility', event: 'cortex:sheet-updated',
    matches: (d) => d.waveId === wave.id && d.sheetId === sheetId,
    open: (e, item) => openSheet(e, wave.id, item),
    seal: (e, data) => seal(e, wave, sheetId, data),
  });
}
