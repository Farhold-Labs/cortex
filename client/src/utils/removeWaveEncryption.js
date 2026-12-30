// Taking a wave's encryption off, for good (v2.185.9). The settings page and
// the ⋮ menu each had a copy of this. Both sent the newest 50 pings only, and
// sent a ping they couldn't open as it was; the server then threw the keys
// away, and everything else in the wave was lost.

import { pingSeal } from './sealPing.js';

const MAX_BYTES = 500 * 1000; // the server takes 512 KiB

/** Opens every ping in the wave and hands the server the text. Throws, with nothing changed, if any can't be opened. */
export async function removeWaveEncryption({ waveId, fetchAPI, e2ee }) {
  // Without the key itself no ping can be opened: say so before starting.
  const key = await e2ee.getWaveKey(waveId).catch(() => null);
  if (!key) throw new Error('Your encryption key is not here yet. Try again once the messages can be read.');

  const opened = [];
  for (let before = null, more = true; more;) {
    const page = await fetchAPI(`/waves/${waveId}/pings?limit=100${before ? `&before=${encodeURIComponent(before)}` : ''}`);
    const pings = page.pings || [];
    for (const ping of pings) {
      if (!ping.encrypted || !ping.nonce || ping.deleted) continue;
      try {
        opened.push({ id: ping.id, content: await e2ee.decryptPing(ping.content, ping.nonce, waveId, ping.keyVersion, pingSeal(ping)) });
      } catch (err) {
        console.error(`Could not open ping ${ping.id}:`, err.message);
        throw new Error('Nothing was changed: some messages could not be opened, and would be lost.');
      }
    }
    // Oldest first within a page, and pages go back in time.
    const oldest = pings[0]?.id;
    more = !!page.hasMore && !!oldest && oldest !== before;
    before = oldest;
  }
  // More than one request can carry, and half a wave is not an option.
  if (new Blob([JSON.stringify(opened)]).size > MAX_BYTES) {
    throw new Error('Nothing was changed: there is too much in it to decrypt at once.');
  }
  await fetchAPI(`/waves/${waveId}/decrypt`, { method: 'POST', body: { pings: opened } });
}
