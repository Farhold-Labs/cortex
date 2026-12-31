# Replacing a wave key that can't be opened

Status: **step 1 built in v2.185.12** (a copy that doesn't open). Step 2 (a copy
that opens and is the wrong key) is not built. Decided 2026-12-31.

## The problem

Each person holds one copy of a wave's key per version, wrapped for them
(`wave_encryption_keys`). A copy is never written over, so that no member can
swap someone's key. The other side of that rule was that a bad copy stayed for
good: the server can't see that it is bad, and a device could ask only for
versions it had no copy of. Its holder couldn't read what was sealed with that
version, and if it was the current one, couldn't write.

It takes a member who holds the key and wraps rubbish on purpose, a hostile
server in the wave naming one of its own members there, a damaged row, or a key
wrapped for a keypair its holder replaced at that very moment.

## The rule

**A new copy is put beside the old one. The person's own device decides, and
the old one is kept.** The same handshake as every other key here.

## How it works

1. **Report.** `POST /api/waves/:id/key/unreadable` names the copy itself and
   the device's public key. Refused if that isn't the person's current key:
   a device with an older keypair can't open any copy and would report them all.
   The row is marked (`reported_at`).
2. **Ask.** A reported version counts as missing (`missingWaveKeyVersions()`,
   `copyMissingKeyVersions()`), so the ordinary key request goes out, to other
   servers too.
3. **Offer.** `giveWaveKey()` is where every grant ends. No copy: stored. A
   reported one: put in `wave_key_offers`, format 2 only. Otherwise nothing. One
   offer per giver, and after it was looked at in vain, another a day later.
   Five may wait per version. Only those the device hasn't looked at count.
4. **Try.** `GET /api/waves/:id/key-offers` gives the offers and up to ten sealed
   pings of that version, the newest of each author. The device checks who
   wrapped an offer, opens it, and tries it on those pings.
5. **Answer.** `POST /api/waves/:id/key-offers/:offerId { accept, later }`.
   Accepted, the two copies change places in one transaction and the old one is
   `kept`. One that doesn't open is `refused`. One that opens nothing in the wave
   (`tried`), or whose sender can't be checked just now (`unchecked`), is set
   aside: it stays to be tried again, at most 20 of them, and holds no place a
   good one needs. After the first look at each, the others are asked again.
   One that is `tried` never goes back to `unchecked`: once the pings it failed
   on are gone, that is all that tells it from a good one.

A device reports only what is wrong with the copy: it doesn't open
(`KEY_UNREADABLE`), or its sender's fingerprint never signed the key it was
wrapped with (`KEY_UNTRUSTED`). When something can't be fetched, or none of the
sender's statements can be had, it reports nothing.

**"Never signed" is said only on statements read after the check began.** The key
was wrapped before that, so if its sender signed it, the statement is in there.
Judged by older ones, someone who has just replaced their keys looks like a
forger. For someone on another server, theirs is asked at that moment
(`/api/e2ee/keys/remote?fresh=1`), and only its answer (`confirmed`) counts, not
a copy kept from before. If a reported copy opens
after all, the device takes the report back.

**What counts as proof.** A ping by whoever offers the key proves nothing: they
could have sealed it with the key they made up. So the offer must open someone
else's, unless nobody else wrote any or nothing was sealed with that version.
One exception: the wave's owner and moderators, whose own ping counts, because
they could give everyone a new key anyway. Without it, rubbish from one member
in a small wave would be all there is to try the owner's good key on.

## What must stay so

- **A reported row still counts as holding the key** in `waveNeedsRekey()`. The
  report is only that person's word. Believed there, someone about to be removed
  could report their key, and the wave would not be renewed after they left.
- **To give a key, one's own copy must not be reported** (`canGiveWaveKey()`).
- **Only for oneself.** No member and no other server can have an offer stored
  for someone who didn't report, or answer one that isn't theirs.
- **`/key-offers` asks for a hidden wave's PIN.** It hands out sealed pings. The
  other key routes don't (`WAVE_KEY_ROUTE`).
- **Replacing one's keypair** clears offers and kept copies, which nothing opens
  afterwards. A copy the device leaves out is named (`was`): if a new one took
  its place meanwhile, the replacement is refused and starts again.
- Starting over, an admin's reset, and decrypting a wave clear them too.

## When nobody has a good copy

Nothing is deleted, and the request stays open. For the current version, the
owner or a moderator can renew the key: everyone gets the new version, and that
person reads and writes from then on. What was sealed before stays sealed.

## Between servers

No new message, one new field. A copy's server keeps the report and the offers
for its own people. The wave's server closes a request at the first full answer.
If that one was no use, the device asks again, and the request names who has
given which version already (`given`, on `wave_key_request` and
`wave_key_request_relay`). Those people aren't asked, and an answer from them
isn't passed on or counted, so the request stays open for others. An older server
ignores the field, and there the same giver can still close it.

A hostile server can answer once for each of its people in the wave, and its
own word is all there is on who signed what there. If it hands out a key that
opens but won't say who made it, that copy is neither used nor reported. Remove
its people from the wave.

## Step 2, not built

A copy can open and be the wrong key: others' pings don't open with it, and they
can't read what its holder sends. It is harder to tell, because one member can
send rubbish. The plan: the wave offers **Ask for this key again** once pings by
two others fail, an offer must open a correctly signed one, and reading tries
kept copies too.
