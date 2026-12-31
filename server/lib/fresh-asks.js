/**
 * When a device may have an ally asked for someone's keys now, rather than be
 * given what was fetched within a day (v2.185.12, `fresh=1`).
 *
 * Once in ten seconds for each person asked about, whoever asks; and for each
 * person asking, so many a minute of one ally. An ally counts requests per
 * server, so one account here could otherwise use up its whole server's share.
 * Refused, a device gets what is known, not marked as confirmed.
 */
export function createFreshAsks({ apart = 10_000, perMinute = 30, most = 5000 } = {}) {
  const people = new Map(); // `${node}|${person asked about}` -> when
  const askers = new Map(); // `${node}|${person asking}` -> { since, count }

  return function mayAsk(nodeName, userId, askerId, now = Date.now()) {
    const person = `${nodeName}|${userId}`;
    const asker = `${nodeName}|${askerId}`;
    if (now - (people.get(person) ?? -Infinity) < apart) return false;
    const mine = askers.get(asker);
    const current = mine && now - mine.since < 60_000 ? mine : null;
    if (current && current.count >= perMinute) return false;
    // Only what is over is let go. Full of what isn't, nothing more is asked:
    // clearing it all would lift every wait at once.
    if (people.size >= most) for (const [k, at] of people) if (now - at >= apart) people.delete(k);
    if (askers.size >= most) for (const [k, a] of askers) if (now - a.since >= 60_000) askers.delete(k);
    if (people.size >= most || (!current && !askers.has(asker) && askers.size >= most)) return false;
    people.set(person, now);
    if (current) current.count += 1;
    else askers.set(asker, { since: now, count: 1 });
    return true;
  };
}
