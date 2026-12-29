import React, { useState, useEffect } from 'react';
import { GlowText } from '../ui/SimpleComponents.jsx';
import { PRIVACY_LEVELS } from '../../config/constants.js';
import { SUCCESS, CONFIRM_DIALOG, FEDERATION, formatError } from '../../../messages.js';
import { useE2EE } from '../../../e2ee-context.jsx';
import { T } from '../../config/terminology.js';
import { PING_TTLS, ttlLabel } from '../../utils/expiry.js';
import { pingSeal } from '../../utils/sealPing.js';

const WaveSettingsModal = ({ isOpen, onClose, wave, groups, fetchAPI, showToast, onUpdate, participants = [], showParticipants, setShowParticipants, federationEnabled, currentUserId, onFederate, isMobile, isAdmin = false, canOpenToServer = false }) => {
  const e2ee = useE2EE();
  const [privacy, setPrivacy] = useState(wave?.privacy || 'private');
  // Announcement settings (v2.82.0)
  const [postPolicy, setPostPolicy] = useState(wave?.postPolicy || 'all');
  const [allowReplies, setAllowReplies] = useState(wave?.allowReplies !== false);
  const [allowReactions, setAllowReactions] = useState(wave?.allowReactions !== false);
  const [pingTtl, setPingTtl] = useState(wave?.pingTtl || null); // v2.122.0
  const [selectedGroup, setSelectedGroup] = useState(wave?.groupId || null);
  const [title, setTitle] = useState(wave?.title || '');
  // Wave staff (v2.88.0)
  const [staff, setStaff] = useState([]);
  const [canManageStaff, setCanManageStaff] = useState(false);
  const [staffHandle, setStaffHandle] = useState('');
  const [staffBusy, setStaffBusy] = useState(false);
  const [decrypting, setDecrypting] = useState(false);

  // Load the staff list whenever the modal opens on a wave.
  useEffect(() => {
    if (!isOpen || !wave?.id) return;
    let cancelled = false;
    fetchAPI(`/waves/${wave.id}/roles`)
      .then(res => {
        if (cancelled) return;
        setStaff(res?.staff || []);
        setCanManageStaff(!!res?.canManage);
      })
      .catch(() => { if (!cancelled) { setStaff([]); setCanManageStaff(false); } });
    return () => { cancelled = true; };
  }, [isOpen, wave?.id, fetchAPI]);

  // role === null removes the appointment.
  const changeStaff = async (userId, role) => {
    setStaffBusy(true);
    try {
      const res = role
        ? await fetchAPI(`/waves/${wave.id}/roles/${userId}`, { method: 'PUT', body: { role } })
        : await fetchAPI(`/waves/${wave.id}/roles/${userId}`, { method: 'DELETE' });
      setStaff(res?.staff || []);
      showToast(role ? `Role set to ${role}` : 'Role removed', 'success');
    } catch (err) {
      showToast(err.message || formatError('Failed to update role'), 'error');
    } finally {
      setStaffBusy(false);
    }
  };

  const addStaff = async (role) => {
    const handle = staffHandle.trim().replace(/^@/, '');
    if (!handle) return;
    setStaffBusy(true);
    try {
      const results = await fetchAPI(`/users/search?q=${encodeURIComponent(handle)}&limit=5`);
      const list = Array.isArray(results) ? results : (results?.users || []);
      const match = list.find(u => (u.handle || '').toLowerCase() === handle.toLowerCase());
      if (!match) {
        showToast(`No user @${handle}`, 'error');
        return;
      }
      setStaffHandle('');
      await changeStaff(match.id || match.userId, role);
    } catch (err) {
      showToast(err.message || formatError('Failed to add staff'), 'error');
    } finally {
      setStaffBusy(false);
    }
  };
  const [rebroadcasting, setRebroadcasting] = useState(false); // v2.83.0
  const [encrypting, setEncrypting] = useState(false);
  const [encryptProgress, setEncryptProgress] = useState({ phase: 'idle', encrypted: 0, total: null });

  // Webhooks state
  const [webhooks, setWebhooks] = useState([]);
  const [loadingWebhooks, setLoadingWebhooks] = useState(false);
  const [showAddWebhook, setShowAddWebhook] = useState(false);
  const [editingWebhook, setEditingWebhook] = useState(null);
  const [testingWebhook, setTestingWebhook] = useState(null);

  // New webhook form state
  const [webhookName, setWebhookName] = useState('');
  const [webhookUrl, setWebhookUrl] = useState('');
  const [webhookPlatform, setWebhookPlatform] = useState('discord');
  const [webhookIncludeBots, setWebhookIncludeBots] = useState(true);

  // Posting tokens state
  const [tokens, setTokens] = useState([]);
  const [loadingTokens, setLoadingTokens] = useState(false);
  const [showAddToken, setShowAddToken] = useState(false);
  const [newTokenName, setNewTokenName] = useState('');
  const [revealedToken, setRevealedToken] = useState(null); // { id, plaintext }

  // Incoming webhooks state
  const [incomingWebhooks, setIncomingWebhooks] = useState([]);
  const [loadingIncoming, setLoadingIncoming] = useState(false);
  const [showAddIncoming, setShowAddIncoming] = useState(false);
  const [newIncomingName, setNewIncomingName] = useState('');
  const [revealedWebhookUrl, setRevealedWebhookUrl] = useState(null); // { id, url }

  // Nobody here owns a copy of another server's wave (v2.185.9).
  const isWaveCreator = wave?.federationState !== 'participant'
    && (wave?.createdBy === currentUserId || wave?.creatorId === currentUserId);

  useEffect(() => {
    if (wave) {
      setPrivacy(wave.privacy);
      setSelectedGroup(wave.groupId);
      setTitle(wave.title);
      setPostPolicy(wave.postPolicy || 'all');
      setAllowReplies(wave.allowReplies !== false);
      setAllowReactions(wave.allowReactions !== false);
      setPingTtl(wave.pingTtl || null);
    }
  }, [wave]);

  // Fetch webhooks when modal opens (only for wave creator)
  useEffect(() => {
    if (isOpen && wave && isWaveCreator) {
      setLoadingWebhooks(true);
      fetchAPI(`/waves/${wave.id}/webhooks`)
        .then(data => setWebhooks(data.webhooks || []))
        .catch(err => console.error('Failed to load webhooks:', err))
        .finally(() => setLoadingWebhooks(false));
    }
  }, [isOpen, wave?.id, isWaveCreator]);

  // Fetch posting tokens when modal opens (only for wave creator)
  useEffect(() => {
    if (isOpen && wave && isWaveCreator) {
      setLoadingTokens(true);
      fetchAPI(`/waves/${wave.id}/tokens`)
        .then(data => setTokens(data.tokens || []))
        .catch(err => console.error('Failed to load posting tokens:', err))
        .finally(() => setLoadingTokens(false));
    }
  }, [isOpen, wave?.id, isWaveCreator]);

  // Fetch incoming webhooks when modal opens (only for wave creator)
  useEffect(() => {
    if (isOpen && wave && isWaveCreator) {
      setLoadingIncoming(true);
      fetchAPI(`/waves/${wave.id}/incoming-webhooks`)
        .then(data => setIncomingWebhooks(data.webhooks || []))
        .catch(err => console.error('Failed to load incoming webhooks:', err))
        .finally(() => setLoadingIncoming(false));
    }
  }, [isOpen, wave?.id, isWaveCreator]);

  const handleCreateToken = async () => {
    if (!newTokenName.trim()) {
      showToast('Token name is required', 'error');
      return;
    }
    try {
      const data = await fetchAPI(`/waves/${wave.id}/tokens`, {
        method: 'POST',
        body: { name: newTokenName.trim() },
      });
      setTokens([...tokens, data.token]);
      setRevealedToken({ id: data.token.id, plaintext: data.plaintext });
      setNewTokenName('');
      setShowAddToken(false);
    } catch (err) {
      showToast(err.message || formatError('Failed to create token'), 'error');
    }
  };

  const handleRevokeToken = async (tokenId) => {
    if (!window.confirm('Revoke this posting token? Any scripts using it will stop working.')) return;
    try {
      await fetchAPI(`/waves/${wave.id}/tokens/${tokenId}`, { method: 'DELETE' });
      setTokens(tokens.filter(t => t.id !== tokenId));
      if (revealedToken?.id === tokenId) setRevealedToken(null);
      showToast('Token revoked', 'success');
    } catch (err) {
      showToast(err.message || formatError('Failed to revoke token'), 'error');
    }
  };

  const handleCreateIncomingWebhook = async () => {
    if (!newIncomingName.trim()) {
      showToast('Webhook name is required', 'error');
      return;
    }
    try {
      const data = await fetchAPI(`/waves/${wave.id}/incoming-webhooks`, {
        method: 'POST',
        body: { name: newIncomingName.trim() },
      });
      setIncomingWebhooks([...incomingWebhooks, data.webhook]);
      setRevealedWebhookUrl({ id: data.webhook.id, url: data.url });
      setNewIncomingName('');
      setShowAddIncoming(false);
    } catch (err) {
      showToast(err.message || 'Failed to create incoming webhook', 'error');
    }
  };

  const handleDeleteIncomingWebhook = async (webhookId) => {
    if (!window.confirm('Delete this incoming webhook? Any services posting to it will stop working.')) return;
    try {
      await fetchAPI(`/incoming-webhooks/${webhookId}`, { method: 'DELETE' });
      setIncomingWebhooks(incomingWebhooks.filter(h => h.id !== webhookId));
      if (revealedWebhookUrl?.id === webhookId) setRevealedWebhookUrl(null);
      showToast('Incoming webhook deleted', 'success');
    } catch (err) {
      showToast(err.message || 'Failed to delete incoming webhook', 'error');
    }
  };

  const resetWebhookForm = () => {
    setWebhookName('');
    setWebhookUrl('');
    setWebhookPlatform('discord');
    setWebhookIncludeBots(true);
    setShowAddWebhook(false);
    setEditingWebhook(null);
  };

  const handleAddWebhook = async () => {
    if (!webhookName.trim() || !webhookUrl.trim()) {
      showToast('Name and URL are required', 'error');
      return;
    }

    try {
      const data = await fetchAPI(`/waves/${wave.id}/webhooks`, {
        method: 'POST',
        body: {
          name: webhookName,
          url: webhookUrl,
          platform: webhookPlatform,
          includeBotMessages: webhookIncludeBots,
        },
      });
      setWebhooks([...webhooks, data.webhook]);
      showToast('Webhook created', 'success');
      resetWebhookForm();
    } catch (err) {
      showToast(err.message || formatError('Failed to create webhook'), 'error');
    }
  };

  const handleUpdateWebhook = async (webhookId, updates) => {
    try {
      const data = await fetchAPI(`/webhooks/${webhookId}`, {
        method: 'PUT',
        body: updates,
      });
      setWebhooks(webhooks.map(w => w.id === webhookId ? data.webhook : w));
      if (updates.enabled !== undefined) {
        showToast(updates.enabled ? 'Webhook enabled' : 'Webhook disabled', 'success');
      }
    } catch (err) {
      showToast(err.message || formatError('Failed to update webhook'), 'error');
    }
  };

  const handleDeleteWebhook = async (webhookId) => {
    if (!window.confirm(CONFIRM_DIALOG.deleteWebhook)) return;
    try {
      await fetchAPI(`/webhooks/${webhookId}`, { method: 'DELETE' });
      setWebhooks(webhooks.filter(w => w.id !== webhookId));
      showToast('Webhook deleted', 'success');
    } catch (err) {
      showToast(err.message || formatError('Failed to delete webhook'), 'error');
    }
  };

  const handleTestWebhook = async (webhookId) => {
    setTestingWebhook(webhookId);
    try {
      await fetchAPI(`/webhooks/${webhookId}/test`, { method: 'POST' });
      showToast('Test message sent!', 'success');
    } catch (err) {
      showToast(err.message || formatError('Test failed'), 'error');
    } finally {
      setTestingWebhook(null);
    }
  };

  if (!isOpen || !wave) return null;

  const handleSave = async () => {
    try {
      await fetchAPI(`/waves/${wave.id}`, {
        method: 'PUT',
        body: { title, privacy, groupId: privacy === 'group' ? selectedGroup : null,
                postPolicy, allowReplies, allowReactions,
                // Sent only when changed, so saving the title of a wave whose
                // timer arrived from its origin port leaves it alone.
                ...((wave.pingTtl || null) !== pingTtl ? { pingTtl } : {}) },
      });
      showToast(SUCCESS.waveUpdated, 'success');
      onUpdate();
      onClose();
    } catch (err) {
      showToast(err.message || formatError(`Failed to update ${T.wave}`), 'error');
    }
  };

  // v2.83.0 — re-send this wave to allied ports. Reports per-port outcome
  // rather than a bare success: the whole point of pressing it is knowing
  // whether the wave actually arrived somewhere.
  const handleRebroadcast = async () => {
    setRebroadcasting(true);
    try {
      const r = await fetchAPI(`/waves/${wave.id}/rebroadcast`, { method: 'POST' });
      const failed = (r.results || []).filter(x => !x.ok);
      if (r.delivered > 0 && !failed.length) {
        showToast(`Sent to ${r.delivered} allied port${r.delivered === 1 ? '' : 's'}`, 'success');
      } else if (r.delivered > 0) {
        showToast(`Sent to ${r.delivered} of ${r.attempted} — failed: ${failed.map(f => f.node).join(', ')}`, 'warning');
      } else {
        showToast(`No port accepted it — ${failed.map(f => f.node + ' (' + (f.error || f.status) + ')').join(', ')}`, 'error');
      }
    } catch (err) {
      showToast(err.message || 'Re-broadcast failed', 'error');
    } finally {
      setRebroadcasting(false);
    }
  };

  // v2.136.1: a broadcast is everyone's, here and on every allied port; only
  // an instance admin makes or ends one.
  const [broadcasting, setBroadcasting] = useState(false);
  const handleBroadcast = async (everyone) => {
    setBroadcasting(true);
    try {
      const r = await fetchAPI(`/waves/${wave.id}/broadcast`, { method: 'POST', body: { everyone } });
      showToast(everyone
        ? `Broadcast: everyone here and on ${r.delivered} allied port${r.delivered === 1 ? '' : 's'} can read it`
        : 'No longer broadcast: only the people in it can read it', 'success');
      onUpdate && onUpdate();
    } catch (err) {
      showToast(err?.data?.error || err.message || 'Could not change that', 'error');
    } finally {
      setBroadcasting(false);
    }
  };

  const handleDecryptWave = async () => {
    if (!wave.encrypted) {
      showToast(`${T.Wave} is not encrypted`, 'error');
      return;
    }

    if (!e2ee.isUnlocked) {
      showToast(`Unlock E2EE first to decrypt this ${T.wave}`, 'error');
      return;
    }

    // Verify we actually hold the wave key before proceeding — if we don't,
    // decryption will silently store ciphertext as plaintext and corrupt the wave.
    let hasWaveKey = false;
    try {
      const key = await e2ee.getWaveKey(wave.id);
      hasWaveKey = !!key;
    } catch {}
    if (!hasWaveKey) {
      showToast('Your encryption key is not available yet. Wait for key redistribution to complete before decrypting.', 'error');
      return;
    }

    const confirmed = window.confirm(
      'This will permanently decrypt all messages in this wave. Encrypted content will be converted to plain text. This cannot be undone.\n\nContinue?'
    );
    if (!confirmed) return;

    setDecrypting(true);
    try {
      // Fetch all pings in the wave
      const pingsData = await fetchAPI(`/waves/${wave.id}/pings`);
      const pings = pingsData.pings || [];

      console.log(`Decrypting ${pings.length} pings in wave ${wave.id}...`);

      // Decrypt each ping
      const decryptedPings = [];
      for (const ping of pings) {
        try {
          // Check if ping is encrypted (has nonce)
          if (ping.encrypted && ping.nonce) {
            const decryptedContent = await e2ee.decryptPing(ping.content, ping.nonce, wave.id, ping.keyVersion, pingSeal(ping));
            decryptedPings.push({
              id: ping.id,
              content: decryptedContent
            });
          } else {
            // Already decrypted or not encrypted
            decryptedPings.push({
              id: ping.id,
              content: ping.content
            });
          }
        } catch (decryptErr) {
          console.error(`Failed to decrypt ping ${ping.id}:`, decryptErr);
          // If decryption fails, keep original content (might already be decrypted)
          decryptedPings.push({
            id: ping.id,
            content: ping.content
          });
        }
      }

      // Send decrypted pings to server
      await fetchAPI(`/waves/${wave.id}/decrypt`, {
        method: 'POST',
        body: { pings: decryptedPings }
      });

      showToast(`${T.Wave} decrypted successfully! All messages are now unencrypted.`, 'success');
      onUpdate();
      onClose();
    } catch (err) {
      console.error('Wave decryption error:', err);
      showToast(err.message || formatError(`Failed to decrypt ${T.wave}`), 'error');
    } finally {
      setDecrypting(false);
    }
  };

  // v2.155.0: a wave with people on other servers can be encrypted by its
  // own server; their servers replace their plain copies. A copy can't be.
  const hasTravellers = wave?.privacy === 'crossServer' || wave?.privacy === 'cross-server'
    || wave?.federationState === 'origin';
  const isCopy = wave?.federationState === 'participant';

  const handleEncryptWave = async () => {
    if (wave.encrypted) {
      showToast(`${T.Wave} is already encrypted`, 'error');
      return;
    }
    if (!e2ee.isUnlocked) {
      showToast('Unlock E2EE first to enable encryption', 'error');
      return;
    }

    const elsewhere = hasTravellers
      ? '\n\nPeople on other servers are in it. Their servers are sent the encrypted messages to replace the plain copies they hold, and their people are given the key by members who are online. A server could still keep a copy it made before.'
      : '';
    const confirmed = window.confirm(
      `Enable end-to-end encryption for this wave?\n\nAll existing and future messages will be encrypted. Participants without E2EE set up will receive keys automatically once they configure encryption.${elsewhere}\n\nDo not close this window until encryption is complete.\n\nContinue?`
    );
    if (!confirmed) return;

    setEncrypting(true);
    setEncryptProgress({ phase: 'setup', encrypted: 0, total: null });
    try {
      // Step 1: generate wave key and distribute to all participants
      const participantIds = participants.map(p => p.id).filter(Boolean);
      const result = await e2ee.enableWaveEncryption(wave.id, participantIds);
      if (!result?.success) throw new Error('Encryption setup failed');

      // Step 2: encrypt all existing messages in batches
      setEncryptProgress({ phase: 'encrypting', encrypted: 0, total: null });
      let totalEncrypted = 0;
      let knownTotal = null;
      let hasMore = true;
      let left = 0;
      while (hasMore) {
        const batch = await e2ee.encryptLegacyWaveBatch(wave.id, 50);
        left = batch.remaining ?? 0;
        totalEncrypted += batch.encrypted;
        if (knownTotal === null) {
          knownTotal = totalEncrypted + (batch.remaining ?? 0);
        }
        // A batch that changed nothing would repeat forever; the wave's
        // banner offers the rest (v2.143.1).
        hasMore = batch.hasMore && batch.encrypted > 0;
        setEncryptProgress({ phase: 'encrypting', encrypted: totalEncrypted, total: knownTotal });
      }

      if (left > 0) {
        showToast(`${T.Wave} encrypted, but ${left} older ${left === 1 ? T.ping : T.pings} could not be. The ${T.wave} offers to try again.`, 'error');
      } else {
        showToast(`${T.Wave} fully encrypted. All messages are now end-to-end encrypted.`, 'success');
      }
      onUpdate();
      onClose();
    } catch (err) {
      console.error('Wave encryption error:', err);
      showToast(err.message || 'Failed to enable encryption', 'error');
      setEncryptProgress({ phase: 'idle', encrypted: 0, total: null });
    } finally {
      setEncrypting(false);
    }
  };

  return (
    <div style={{
      position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.85)',
      display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 100, padding: '20px',
    }}>
      <div style={{
        width: '100%', maxWidth: '450px', maxHeight: '80vh', overflowY: 'auto',
        background: 'linear-gradient(135deg, var(--bg-surface), var(--bg-hover))',
        border: '2px solid var(--accent-teal)40', padding: '24px',
      }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '20px' }}>
          <GlowText color="var(--accent-teal)" size="1.1rem">{T.Wave} Settings</GlowText>
          <button onClick={onClose} disabled={encrypting} style={{ background: 'none', border: 'none', color: encrypting ? 'var(--text-muted)' : 'var(--text-dim)', cursor: encrypting ? 'not-allowed' : 'pointer', fontSize: '1.2rem' }}>✕</button>
        </div>

        <div style={{ marginBottom: '16px' }}>
          <div style={{ color: 'var(--text-dim)', fontSize: '0.75rem', marginBottom: '8px' }}>TITLE</div>
          <input type="text" value={title} onChange={(e) => setTitle(e.target.value)} style={{
            width: '100%', padding: '10px 12px', boxSizing: 'border-box',
            background: 'var(--bg-elevated)', border: '1px solid var(--border-subtle)',
            color: 'var(--text-primary)', fontSize: '0.9rem', fontFamily: 'inherit',
          }} />
        </div>

        {/* Wave staff (v2.88.0). Appointing someone here is what lets an
            announcement wave be delegated without making them a moderator of
            the whole instance. Crew-inherited staff are listed but not editable
            here — they are managed in the crew that owns the wave. */}
        <div style={{ marginBottom: '16px' }}>
          <div style={{ color: 'var(--text-dim)', fontSize: '0.75rem', marginBottom: '8px' }}>
            {T.WAVE} STAFF
          </div>
          <div style={{ color: 'var(--text-muted)', fontSize: '0.7rem', marginBottom: '8px' }}>
            Admins manage this {T.wave}; moderators can post in it when it is announcements-only.
          </div>

          {staff.map(member => (
            <div key={member.userId} style={{
              display: 'flex', alignItems: 'center', gap: '8px', padding: '8px 10px', marginBottom: '6px',
              background: 'var(--bg-elevated)', border: '1px solid var(--border-subtle)',
            }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: '0.85rem', overflow: 'hidden', textOverflow: 'ellipsis' }}>{member.name}</div>
                <div style={{ fontSize: '0.7rem', color: 'var(--text-dim)' }}>
                  @{member.handle} · {member.role}
                  {member.source === 'crew' && ' · from crew'}
                  {member.source === 'owner' && ' · owner'}
                  {member.inactive && ` · can't see this ${T.wave}, so has no powers here`}
                </div>
              </div>
              {canManageStaff && member.source === 'appointed' && (
                <button disabled={staffBusy} onClick={() => changeStaff(member.userId, null)} style={{
                  padding: '4px 8px', background: 'transparent', border: '1px solid var(--border-subtle)',
                  color: 'var(--text-dim)', cursor: 'pointer', fontFamily: 'inherit', fontSize: '0.7rem',
                }}>REMOVE</button>
              )}
            </div>
          ))}

          {canManageStaff && (
            <div style={{ display: 'flex', gap: '6px', marginTop: '8px' }}>
              <input
                type="text" value={staffHandle} placeholder="handle"
                onChange={(e) => setStaffHandle(e.target.value)}
                style={{
                  flex: 1, padding: '8px 10px', background: 'var(--bg-elevated)',
                  border: '1px solid var(--border-subtle)', color: 'var(--text-primary)',
                  fontFamily: 'inherit', fontSize: '0.8rem', minWidth: 0,
                }}
              />
              <button disabled={staffBusy || !staffHandle.trim()} onClick={() => addStaff('moderator')} style={{
                padding: '8px 10px', background: 'var(--bg-elevated)', border: '1px solid var(--border-subtle)',
                color: 'var(--text-primary)', cursor: 'pointer', fontFamily: 'inherit', fontSize: '0.7rem',
              }}>+ MOD</button>
              <button disabled={staffBusy || !staffHandle.trim()} onClick={() => addStaff('admin')} style={{
                padding: '8px 10px', background: 'var(--bg-elevated)', border: '1px solid var(--border-subtle)',
                color: 'var(--text-primary)', cursor: 'pointer', fontFamily: 'inherit', fontSize: '0.7rem',
              }}>+ ADMIN</button>
            </div>
          )}
        </div>

        {/* Announcement settings (v2.82.0). Privacy says who may SEE; these say
            who may WRITE, and whether the wave takes interaction at all. */}
        <div style={{ marginBottom: '16px' }}>
          <div style={{ color: 'var(--text-dim)', fontSize: '0.75rem', marginBottom: '8px' }}>WHO CAN POST</div>
          {[['all', '👥', 'Everyone', `Any participant can post in this ${T.wave}`],
            ['staff', '📢', 'Announcements only', `Only you and moderators can post`]].map(([key, icon, label, desc]) => (
            <button key={key} onClick={() => setPostPolicy(key)} style={{
              width: '100%', padding: '12px', marginBottom: '8px', textAlign: 'left',
              background: postPolicy === key ? 'var(--overlay-amber)' : 'var(--bg-elevated)',
              border: `1px solid ${postPolicy === key ? 'var(--accent-amber)' : 'var(--border-subtle)'}`,
              cursor: 'pointer', color: 'var(--text-primary)', fontFamily: 'inherit',
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <span>{icon}</span>
                <div>
                  <div style={{ fontSize: '0.85rem' }}>{label}</div>
                  <div style={{ fontSize: '0.7rem', color: 'var(--text-dim)' }}>{desc}</div>
                </div>
              </div>
            </button>
          ))}

          <div style={{ color: 'var(--text-dim)', fontSize: '0.75rem', margin: '14px 0 8px' }}>INTERACTION</div>
          {[[allowReplies, setAllowReplies, 'Allow replies', `People can reply to ${T.pings} here`],
            [allowReactions, setAllowReactions, 'Allow reactions', 'People can react with emoji']].map(([val, setter, label, desc], i) => (
            <label key={i} style={{
              display: 'flex', alignItems: 'center', gap: '10px', padding: '10px',
              marginBottom: '6px', background: 'var(--bg-elevated)',
              border: '1px solid var(--border-subtle)', cursor: 'pointer',
            }}>
              <input type="checkbox" checked={val} onChange={(e) => setter(e.target.checked)} />
              <div>
                <div style={{ fontSize: '0.85rem', color: 'var(--text-primary)' }}>{label}</div>
                <div style={{ fontSize: '0.7rem', color: 'var(--text-dim)' }}>{desc}</div>
              </div>
            </label>
          ))}
        </div>

        {/* Disappearing pings (v2.122.0) — a ceiling for everything sent from
            now on; what was already sent keeps the expiry it was sent with. */}
        <div style={{ marginBottom: '16px' }}>
          <div style={{ color: 'var(--text-dim)', fontSize: '0.75rem', marginBottom: '8px' }}>DISAPPEARING {T.PINGS}</div>
          <div role="group" aria-label={`Disappearing ${T.pings}`} style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
            {[{ seconds: null, short: 'OFF' }, ...PING_TTLS].map(opt => {
              const active = (pingTtl || null) === opt.seconds;
              return (
                <button key={opt.short} onClick={() => setPingTtl(opt.seconds)} aria-pressed={active} style={{
                  minWidth: '44px', padding: '8px 10px',
                  background: active ? 'var(--accent-teal)20' : 'var(--bg-elevated)',
                  border: `1px solid ${active ? 'var(--accent-teal)' : 'var(--border-subtle)'}`,
                  color: active ? 'var(--accent-teal)' : 'var(--text-primary)',
                  cursor: 'pointer', fontFamily: 'inherit', fontSize: '0.75rem',
                }}>{opt.short}</button>
              );
            })}
          </div>
          <div style={{ fontSize: '0.7rem', color: 'var(--text-dim)', marginTop: '6px', lineHeight: 1.4 }}>
            {pingTtl
              ? `New ${T.pings} disappear ${ttlLabel(pingTtl)} after they are sent. People can choose a shorter time, not a longer one. ${T.Pings} already sent keep theirs.`
              : `${T.Pings} stay unless their sender chooses a timer.`}
          </div>
        </div>

        {wave?.channelId && wave?.communityId ? (
          // v2.134.0: in a Community channel, who sees a wave is chosen under
          // ⋮ → Who can see this, by the community's owners and admins.
          <div style={{ marginBottom: '16px', color: 'var(--text-secondary)', fontSize: '0.75rem', lineHeight: 1.45 }}>
            <div style={{ color: 'var(--text-dim)', marginBottom: '6px' }}>WHO CAN SEE IT</div>
            This {T.wave} is in a community channel. Who can see it is under ⋮ → Who can see this.
          </div>
        ) : (privacy === 'crossServer' || privacy === 'cross-server') ? (
          // Federated because of who is in it, not a setting to switch (v2.135.0).
          <div style={{ marginBottom: '16px', color: 'var(--text-secondary)', fontSize: '0.75rem', lineHeight: 1.45 }}>
            <div style={{ color: 'var(--text-dim)', marginBottom: '6px' }}>WHO CAN SEE IT</div>
            {wave?.federationAudience === 'everyone'
              ? <>Everyone here and on every allied port ({PRIVACY_LEVELS.crossServer.name}: a broadcast).</>
              : <>Only the people in it, here and on other ports.</>}
          </div>
        ) : (
        <div style={{ marginBottom: '16px' }}>
          <div style={{ color: 'var(--text-dim)', fontSize: '0.75rem', marginBottom: '8px' }}>WHO CAN SEE IT</div>
          {/* v2.140.0: Everyone is server staff's to choose; a wave already open to everyone can stay so. */}
          {Object.entries(PRIVACY_LEVELS).filter(([key]) => key !== 'crossServer'
            && (key !== 'public' || canOpenToServer || wave?.privacy === 'public')).map(([key, config]) => (
            <button key={key} onClick={() => { setPrivacy(key); if (key !== 'group') setSelectedGroup(null); }}
              style={{
                width: '100%', padding: '12px', marginBottom: '8px', textAlign: 'left',
                background: privacy === key ? config.bgColor : 'var(--bg-elevated)',
                border: `1px solid ${privacy === key ? config.color : 'var(--border-subtle)'}`, cursor: 'pointer',
              }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <span style={{ color: config.color, fontSize: '1.1rem' }}>{config.icon}</span>
                <div>
                  <div style={{ color: config.color }}>{key === 'public' ? 'Everyone on this server' : key === 'group' ? `A whole ${T.crew}` : config.name}</div>
                  <div style={{ color: 'var(--text-muted)', fontSize: '0.7rem' }}>{config.desc}</div>
                </div>
              </div>
            </button>
          ))}
        </div>
        )}

        {privacy === 'group' && !(wave?.channelId && wave?.communityId) && (
          <div style={{ marginBottom: '16px' }}>
            <div style={{ color: 'var(--text-dim)', fontSize: '0.75rem', marginBottom: '8px' }}>SELECT {T.CREW}</div>
            {groups.length === 0 ? (
              <div style={{ color: 'var(--text-muted)', padding: '10px', background: 'var(--bg-elevated)' }}>No {T.crews} available</div>
            ) : groups.map(g => (
              <button key={g.id} onClick={() => setSelectedGroup(g.id)} style={{
                width: '100%', padding: '10px', marginBottom: '4px', textAlign: 'left',
                background: selectedGroup === g.id ? 'var(--accent-amber)15' : 'var(--bg-elevated)',
                border: `1px solid ${selectedGroup === g.id ? 'var(--accent-amber)' : 'var(--border-subtle)'}`, cursor: 'pointer',
              }}>
                <div style={{ color: 'var(--text-primary)' }}>{g.name}</div>
                <div style={{ color: 'var(--text-muted)', fontSize: '0.7rem' }}>{g.memberCount} members</div>
              </button>
            ))}
          </div>
        )}

        {/* Participants Section */}
        {participants.length > 0 && (
          <div style={{ marginBottom: '16px' }}>
            <div style={{ color: 'var(--text-dim)', fontSize: '0.75rem', marginBottom: '8px' }}>PARTICIPANTS ({participants.length})</div>
            <button
              onClick={() => { setShowParticipants(!showParticipants); onClose(); }}
              style={{
                width: '100%', padding: '12px', textAlign: 'left',
                background: showParticipants ? 'var(--accent-green)15' : 'var(--bg-elevated)',
                border: `1px solid ${showParticipants ? 'var(--accent-green)' : 'var(--border-subtle)'}`,
                color: showParticipants ? 'var(--accent-green)' : 'var(--text-primary)',
                cursor: 'pointer', fontFamily: 'monospace',
              }}
            >
              {showParticipants ? '✓ Participants panel visible' : 'Show participants panel'}
            </button>
          </div>
        )}

        {/* Federation Section */}
        {federationEnabled && (wave?.createdBy === currentUserId || isAdmin) && wave?.federationState !== 'participant' && !(wave?.channelId && wave?.communityId) && (
          <div style={{ marginBottom: '16px' }}>
            <div style={{ color: 'var(--text-dim)', fontSize: '0.75rem', marginBottom: '8px' }}>{FEDERATION.verseSection}</div>
            {/* v2.142.0: people on other servers can't read an encrypted wave yet. */}
            {wave?.createdBy === currentUserId && wave?.encrypted && wave?.federationState !== 'origin' && (
              <div style={{ color: 'var(--text-muted)', fontSize: '0.75rem', lineHeight: 1.5 }}>
                This {T.wave} is end-to-end encrypted. People on other servers can't read encrypted {T.waves} yet, so they can't be invited to it.
              </div>
            )}
            {wave?.createdBy === currentUserId && !(wave?.encrypted && wave?.federationState !== 'origin') && (
            <button
              onClick={onFederate}
              style={{
                width: '100%', padding: '12px', textAlign: 'left',
                background: wave?.federationState === 'origin' ? 'var(--accent-teal)15' : 'var(--bg-elevated)',
                border: `1px solid ${wave?.federationState === 'origin' ? 'var(--accent-teal)' : 'var(--border-subtle)'}`,
                color: wave?.federationState === 'origin' ? 'var(--accent-teal)' : 'var(--text-primary)',
                cursor: 'pointer', fontFamily: 'monospace',
                display: 'flex', alignItems: 'center', gap: '8px',
              }}
            >
              <span>◇</span>
              {wave?.federationState === 'origin' ? FEDERATION.manageTravelers : FEDERATION.broadcastBtn}
            </button>
            )}

            {isAdmin && !wave?.encrypted && (
              <div style={{ marginTop: '8px' }}>
                <button
                  onClick={() => handleBroadcast(wave?.federationAudience !== 'everyone')}
                  disabled={broadcasting}
                  style={{
                    width: '100%', padding: '12px', textAlign: 'left',
                    background: wave?.federationAudience === 'everyone' ? 'var(--accent-teal)15' : 'var(--bg-elevated)',
                    border: `1px solid ${wave?.federationAudience === 'everyone' ? 'var(--accent-teal)' : 'var(--border-subtle)'}`,
                    color: wave?.federationAudience === 'everyone' ? 'var(--accent-teal)' : 'var(--text-primary)',
                    cursor: broadcasting ? 'wait' : 'pointer', fontFamily: 'monospace',
                  }}
                >
                  {broadcasting ? '…' : wave?.federationAudience === 'everyone' ? 'STOP BROADCASTING' : 'BROADCAST TO ALLIED PORTS'}
                </button>
                <div style={{ color: 'var(--text-muted)', fontSize: '0.7rem', marginTop: '6px', lineHeight: 1.5 }}>
                  {wave?.federationAudience === 'everyone'
                    ? `Everyone on this port and every allied port can read this ${T.wave}. Stopping keeps it to the people in it, on every port.`
                    : `Everyone on this port and every allied port will be able to read it, as with Cortex Updates. Admins only.`}
                </div>
              </div>
            )}

            {/* v2.83.0 — a Verse-Wide wave is pushed to allied ports only at the
                moment it is promoted. Ports allied later never received it, and
                nothing in the UI could fix that. This re-sends on demand. */}
            {(wave?.privacy === 'crossServer' || wave?.privacy === 'cross-server') && (
              <>
                <button
                  onClick={handleRebroadcast}
                  disabled={rebroadcasting}
                  style={{
                    width: '100%', padding: '12px', marginTop: '8px', textAlign: 'left',
                    background: 'var(--bg-elevated)', border: '1px solid var(--border-subtle)',
                    color: 'var(--text-primary)', cursor: rebroadcasting ? 'wait' : 'pointer',
                    fontFamily: 'monospace', display: 'flex', alignItems: 'center', gap: '8px',
                  }}
                >
                  <span>⟳</span>
                  {rebroadcasting ? 'BROADCASTING…' : 'RE-BROADCAST TO ALLIED PORTS'}
                </button>
                <div style={{ color: 'var(--text-muted)', fontSize: '0.7rem', marginTop: '6px', lineHeight: 1.5 }}>
                  Sends this {T.wave} and its history to every allied port again. Use it when a
                  port was allied after this {T.wave} went Verse-Wide, so never received it.
                  Ports that already have it are unaffected.
                </div>
              </>
            )}
          </div>
        )}

        {/* Encryption controls — shown to wave creator when E2EE is unlocked */}
        {isWaveCreator && e2ee.isUnlocked && (
          <div style={{ marginBottom: '16px' }}>
            <div style={{ color: 'var(--text-dim)', fontSize: '0.75rem', marginBottom: '8px' }}>ENCRYPTION</div>

            {!wave.encrypted && isCopy ? (
              <div style={{ color: 'var(--text-muted)', fontSize: '0.75rem', lineHeight: 1.5 }}>
                This {T.wave} belongs to {wave.originNode || 'another server'}; only its own server can encrypt it.
              </div>
            ) : !wave.encrypted ? (
              <button
                onClick={handleEncryptWave}
                disabled={encrypting}
                style={{
                  width: '100%', padding: '12px', textAlign: 'left',
                  background: 'var(--accent-teal)15',
                  border: '1px solid var(--accent-teal)',
                  color: 'var(--accent-teal)',
                  cursor: encrypting ? 'wait' : 'pointer',
                  fontFamily: 'monospace',
                  display: 'flex', alignItems: 'center', gap: '8px',
                  opacity: encrypting ? 0.8 : 1,
                }}
              >
                <span>{encrypting ? '⏳' : '🔒'}</span>
                <div style={{ flex: 1 }}>
                  {encrypting ? (
                    <>
                      <div>
                        {encryptProgress.phase === 'setup'
                          ? 'Setting up encryption keys...'
                          : encryptProgress.total !== null
                            ? `Encrypting messages... ${encryptProgress.encrypted} / ${encryptProgress.total}`
                            : 'Encrypting messages...'}
                      </div>
                      {encryptProgress.phase === 'encrypting' && encryptProgress.total !== null && (
                        <div style={{ marginTop: '6px', background: 'var(--bg-surface)', height: '3px', borderRadius: '2px', overflow: 'hidden' }}>
                          <div style={{
                            width: `${Math.min(100, Math.round((encryptProgress.encrypted / encryptProgress.total) * 100))}%`,
                            height: '100%', background: 'var(--accent-teal)', transition: 'width 0.3s ease',
                          }} />
                        </div>
                      )}
                      <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', marginTop: '4px' }}>
                        Do not close this window
                      </div>
                    </>
                  ) : (
                    <>
                      <div>Enable Encryption (E2EE)</div>
                      <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                        Encrypts all existing and future messages
                      </div>
                    </>
                  )}
                </div>
              </button>
            ) : (
              <button
                onClick={handleDecryptWave}
                disabled={decrypting}
                style={{
                  width: '100%', padding: '12px', textAlign: 'left',
                  background: 'var(--accent-orange)15',
                  border: '1px solid var(--accent-orange)',
                  color: 'var(--accent-orange)',
                  cursor: decrypting ? 'wait' : 'pointer',
                  fontFamily: 'monospace',
                  display: 'flex', alignItems: 'center', gap: '8px',
                  opacity: decrypting ? 0.6 : 1,
                }}
              >
                <span>🔓</span>
                <div style={{ flex: 1 }}>
                  <div>{decrypting ? `Decrypting ${T.wave}...` : `Decrypt ${T.Wave} (Remove E2EE)`}</div>
                  <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                    Convert all encrypted messages to plain text
                  </div>
                </div>
              </button>
            )}
          </div>
        )}

        {/* Outgoing Webhooks - Only show for wave creator */}
        {isWaveCreator && (
          <div style={{ marginBottom: '16px' }}>
            <div style={{ color: 'var(--text-dim)', fontSize: '0.75rem', marginBottom: '8px' }}>
              OUTGOING WEBHOOKS
              <span style={{ color: 'var(--text-muted)', marginLeft: '8px', fontWeight: 'normal' }}>
                ({webhooks.length}/5)
              </span>
            </div>

            {loadingWebhooks ? (
              <div style={{ color: 'var(--text-muted)', padding: '10px', background: 'var(--bg-elevated)' }}>
                Loading webhooks...
              </div>
            ) : (
              <>
                {/* Webhook List */}
                {webhooks.map(webhook => (
                  <div key={webhook.id} style={{
                    padding: '10px 12px', marginBottom: '8px',
                    background: webhook.enabled ? 'var(--bg-elevated)' : 'var(--bg-surface)',
                    border: `1px solid ${webhook.enabled ? 'var(--border-subtle)' : 'var(--border-dim)'}`,
                    opacity: webhook.enabled ? 1 : 0.6,
                  }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '4px' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <span style={{ fontSize: '0.9rem' }}>
                          {webhook.platform === 'discord' ? '💬' : webhook.platform === 'slack' ? '📱' : webhook.platform === 'teams' ? '👥' : '🔗'}
                        </span>
                        <span style={{ color: 'var(--text-primary)', fontWeight: 500 }}>{webhook.name}</span>
                      </div>
                      <div style={{ display: 'flex', gap: '4px' }}>
                        <button
                          onClick={() => handleTestWebhook(webhook.id)}
                          disabled={testingWebhook === webhook.id || !webhook.enabled}
                          title="Send test message"
                          style={{
                            padding: '4px 8px', background: 'var(--bg-surface)', border: '1px solid var(--border-subtle)',
                            color: 'var(--text-dim)', cursor: testingWebhook === webhook.id ? 'wait' : 'pointer', fontSize: '0.75rem',
                          }}
                        >
                          {testingWebhook === webhook.id ? '...' : 'Test'}
                        </button>
                        <button
                          onClick={() => handleUpdateWebhook(webhook.id, { enabled: !webhook.enabled })}
                          title={webhook.enabled ? 'Disable' : 'Enable'}
                          style={{
                            padding: '4px 8px', background: webhook.enabled ? 'var(--accent-green)20' : 'var(--bg-surface)',
                            border: `1px solid ${webhook.enabled ? 'var(--accent-green)' : 'var(--border-subtle)'}`,
                            color: webhook.enabled ? 'var(--accent-green)' : 'var(--text-dim)', cursor: 'pointer', fontSize: '0.75rem',
                          }}
                        >
                          {webhook.enabled ? 'On' : 'Off'}
                        </button>
                        <button
                          onClick={() => handleDeleteWebhook(webhook.id)}
                          title="Delete webhook"
                          style={{
                            padding: '4px 8px', background: 'var(--bg-surface)', border: '1px solid var(--accent-red)',
                            color: 'var(--accent-red)', cursor: 'pointer', fontSize: '0.75rem',
                          }}
                        >
                          ✕
                        </button>
                      </div>
                    </div>
                    <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>
                      {webhook.platform.charAt(0).toUpperCase() + webhook.platform.slice(1)} • {webhook.url}
                      {webhook.totalSent > 0 && ` • ${webhook.totalSent} sent`}
                      {webhook.totalErrors > 0 && <span style={{ color: 'var(--accent-red)' }}> • {webhook.totalErrors} errors</span>}
                    </div>
                  </div>
                ))}

                {/* Add Webhook Form */}
                {showAddWebhook ? (
                  <div style={{ padding: '12px', background: 'var(--bg-elevated)', border: '1px solid var(--accent-purple)', marginBottom: '8px' }}>
                    <div style={{ marginBottom: '8px' }}>
                      <input
                        type="text"
                        placeholder="Webhook name (e.g., Discord Updates)"
                        value={webhookName}
                        onChange={(e) => setWebhookName(e.target.value)}
                        style={{
                          width: '100%', padding: '8px', boxSizing: 'border-box',
                          background: 'var(--bg-surface)', border: '1px solid var(--border-subtle)',
                          color: 'var(--text-primary)', fontSize: '0.85rem', fontFamily: 'inherit',
                        }}
                      />
                    </div>
                    <div style={{ marginBottom: '8px' }}>
                      <select
                        value={webhookPlatform}
                        onChange={(e) => setWebhookPlatform(e.target.value)}
                        style={{
                          width: '100%', padding: '8px', boxSizing: 'border-box',
                          background: 'var(--bg-surface)', border: '1px solid var(--border-subtle)',
                          color: 'var(--text-primary)', fontSize: '0.85rem', fontFamily: 'inherit',
                        }}
                      >
                        <option value="discord">Discord</option>
                        <option value="slack">Slack</option>
                        <option value="teams">Microsoft Teams</option>
                        <option value="generic">Generic (JSON)</option>
                      </select>
                    </div>
                    <div style={{ marginBottom: '8px' }}>
                      <input
                        type="url"
                        placeholder="Webhook URL (https://...)"
                        value={webhookUrl}
                        onChange={(e) => setWebhookUrl(e.target.value)}
                        style={{
                          width: '100%', padding: '8px', boxSizing: 'border-box',
                          background: 'var(--bg-surface)', border: '1px solid var(--border-subtle)',
                          color: 'var(--text-primary)', fontSize: '0.85rem', fontFamily: 'inherit',
                        }}
                      />
                    </div>
                    <div style={{ marginBottom: '12px' }}>
                      <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '0.8rem', color: 'var(--text-dim)' }}>
                        <input
                          type="checkbox"
                          checked={webhookIncludeBots}
                          onChange={(e) => setWebhookIncludeBots(e.target.checked)}
                        />
                        Include bot messages
                      </label>
                    </div>
                    <div style={{ display: 'flex', gap: '8px' }}>
                      <button
                        onClick={resetWebhookForm}
                        style={{
                          flex: 1, padding: '8px', background: 'transparent',
                          border: '1px solid var(--border-subtle)', color: 'var(--text-dim)', cursor: 'pointer', fontSize: '0.85rem',
                        }}
                      >
                        Cancel
                      </button>
                      <button
                        onClick={handleAddWebhook}
                        style={{
                          flex: 1, padding: '8px', background: 'var(--accent-purple)20',
                          border: '1px solid var(--accent-purple)', color: 'var(--accent-purple)', cursor: 'pointer', fontSize: '0.85rem',
                        }}
                      >
                        Add Webhook
                      </button>
                    </div>
                  </div>
                ) : webhooks.length < 5 && (
                  <button
                    onClick={() => setShowAddWebhook(true)}
                    style={{
                      width: '100%', padding: '10px', textAlign: 'left',
                      background: 'var(--bg-elevated)', border: '1px dashed var(--border-subtle)',
                      color: 'var(--text-dim)', cursor: 'pointer', fontFamily: 'monospace',
                      display: 'flex', alignItems: 'center', gap: '8px',
                    }}
                  >
                    <span>+</span> Add webhook (Discord, Slack, etc.)
                  </button>
                )}

                {webhooks.length === 0 && !showAddWebhook && (
                  <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginTop: '4px' }}>
                    Auto-forward messages to Discord, Slack, or other services
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {/* Posting Tokens - Only show for wave creator */}
        {isWaveCreator && (
          <div style={{ marginBottom: '16px' }}>
            <div style={{ color: 'var(--text-dim)', fontSize: '0.75rem', marginBottom: '8px' }}>
              POSTING TOKENS
              <span style={{ color: 'var(--text-muted)', marginLeft: '8px', fontWeight: 'normal' }}>
                ({tokens.length}/10)
              </span>
            </div>

            {/* Wave ID — needed for bot API calls */}
            <div style={{
              display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '12px',
              padding: '8px 10px', background: 'var(--bg-elevated)', border: '1px solid var(--border-subtle)',
            }}>
              <span style={{ fontSize: '0.7rem', color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>{T.WAVE} ID</span>
              <span style={{
                flex: 1, fontFamily: 'monospace', fontSize: '0.75rem', color: 'var(--text-secondary)',
                overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
              }}>
                {wave.id}
              </span>
              <button
                onClick={() => { navigator.clipboard?.writeText(wave.id); showToast(`${T.Wave} ID copied`, 'success'); }}
                style={{
                  padding: '3px 8px', background: 'transparent',
                  border: '1px solid var(--border-subtle)', color: 'var(--text-dim)',
                  cursor: 'pointer', fontSize: '0.7rem', whiteSpace: 'nowrap',
                }}
              >
                Copy
              </button>
            </div>

            {/* Revealed token — shown once after creation */}
            {revealedToken && (
              <div style={{
                padding: '10px 12px', marginBottom: '8px',
                background: 'var(--accent-amber)10', border: '1px solid var(--accent-amber)',
              }}>
                <div style={{ fontSize: '0.75rem', color: 'var(--accent-amber)', marginBottom: '6px' }}>
                  Token created — copy it now, it won't be shown again:
                </div>
                <div style={{
                  fontFamily: 'monospace', fontSize: '0.75rem', color: 'var(--text-primary)',
                  wordBreak: 'break-all', background: 'var(--bg-surface)', padding: '6px 8px',
                  border: '1px solid var(--border-subtle)', marginBottom: '6px',
                }}>
                  {revealedToken.plaintext}
                </div>
                <button
                  onClick={() => { navigator.clipboard?.writeText(revealedToken.plaintext); showToast('Token copied', 'success'); }}
                  style={{
                    padding: '4px 10px', background: 'var(--accent-amber)20',
                    border: '1px solid var(--accent-amber)', color: 'var(--accent-amber)',
                    cursor: 'pointer', fontSize: '0.75rem', marginRight: '8px',
                  }}
                >
                  Copy
                </button>
                <button
                  onClick={() => setRevealedToken(null)}
                  style={{
                    padding: '4px 10px', background: 'transparent',
                    border: '1px solid var(--border-subtle)', color: 'var(--text-dim)',
                    cursor: 'pointer', fontSize: '0.75rem',
                  }}
                >
                  Dismiss
                </button>
              </div>
            )}

            {loadingTokens ? (
              <div style={{ color: 'var(--text-muted)', padding: '10px', background: 'var(--bg-elevated)' }}>
                Loading tokens...
              </div>
            ) : (
              <>
                {/* Token List */}
                {tokens.map(token => (
                  <div key={token.id} style={{
                    padding: '10px 12px', marginBottom: '8px',
                    background: 'var(--bg-elevated)', border: '1px solid var(--border-subtle)',
                  }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <div>
                        <span style={{ color: 'var(--text-primary)', fontWeight: 500 }}>{token.name}</span>
                        <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                          Created {new Date(token.createdAt).toLocaleDateString()}
                          {token.lastUsedAt && ` • Last used ${new Date(token.lastUsedAt).toLocaleDateString()}`}
                        </div>
                      </div>
                      <button
                        onClick={() => handleRevokeToken(token.id)}
                        style={{
                          padding: '4px 8px', background: 'var(--bg-surface)',
                          border: '1px solid var(--accent-red)', color: 'var(--accent-red)',
                          cursor: 'pointer', fontSize: '0.75rem',
                        }}
                      >
                        Revoke
                      </button>
                    </div>
                  </div>
                ))}

                {/* Create Token Form */}
                {showAddToken ? (
                  <div style={{ padding: '12px', background: 'var(--bg-elevated)', border: '1px solid var(--accent-amber)', marginBottom: '8px' }}>
                    <input
                      type="text"
                      placeholder="Token name (e.g., Status Bot)"
                      value={newTokenName}
                      onChange={(e) => setNewTokenName(e.target.value)}
                      onKeyDown={(e) => e.key === 'Enter' && handleCreateToken()}
                      style={{
                        width: '100%', padding: '8px', boxSizing: 'border-box',
                        background: 'var(--bg-surface)', border: '1px solid var(--border-subtle)',
                        color: 'var(--text-primary)', fontFamily: 'monospace', fontSize: '0.85rem',
                        marginBottom: '8px',
                      }}
                    />
                    <div style={{ display: 'flex', gap: '8px' }}>
                      <button
                        onClick={() => { setShowAddToken(false); setNewTokenName(''); }}
                        style={{
                          flex: 1, padding: '8px', background: 'transparent',
                          border: '1px solid var(--border-subtle)', color: 'var(--text-dim)', cursor: 'pointer', fontSize: '0.85rem',
                        }}
                      >
                        Cancel
                      </button>
                      <button
                        onClick={handleCreateToken}
                        style={{
                          flex: 1, padding: '8px', background: 'var(--accent-amber)20',
                          border: '1px solid var(--accent-amber)', color: 'var(--accent-amber)', cursor: 'pointer', fontSize: '0.85rem',
                        }}
                      >
                        Create Token
                      </button>
                    </div>
                  </div>
                ) : tokens.length < 10 && (
                  <button
                    onClick={() => setShowAddToken(true)}
                    style={{
                      width: '100%', padding: '10px', textAlign: 'left',
                      background: 'var(--bg-elevated)', border: '1px dashed var(--border-subtle)',
                      color: 'var(--text-dim)', cursor: 'pointer', fontFamily: 'monospace', fontSize: '0.8rem',
                      display: 'flex', alignItems: 'center', gap: '8px',
                    }}
                  >
                    <span>+</span> Create posting token
                  </button>
                )}

                {tokens.length === 0 && !showAddToken && (
                  <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginTop: '4px' }}>
                    Post to this {T.wave} via API without a user account
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {/* Incoming Webhooks - Only show for wave creator */}
        {isWaveCreator && (
          <div style={{ marginBottom: '16px' }}>
            <div style={{ color: 'var(--text-dim)', fontSize: '0.75rem', marginBottom: '8px' }}>
              INCOMING WEBHOOKS
              <span style={{ color: 'var(--text-muted)', marginLeft: '8px', fontWeight: 'normal' }}>
                ({incomingWebhooks.length}/10)
              </span>
            </div>

            {/* Revealed URL — shown once after creation */}
            {revealedWebhookUrl && (
              <div style={{
                padding: '10px 12px', marginBottom: '8px',
                background: 'var(--accent-teal)10', border: '1px solid var(--accent-teal)',
              }}>
                <div style={{ fontSize: '0.75rem', color: 'var(--accent-teal)', marginBottom: '6px' }}>
                  Webhook URL — copy it now, it won't be shown again:
                </div>
                <div style={{
                  fontFamily: 'monospace', fontSize: '0.7rem', color: 'var(--text-primary)',
                  wordBreak: 'break-all', background: 'var(--bg-surface)', padding: '6px 8px',
                  border: '1px solid var(--border-subtle)', marginBottom: '6px',
                }}>
                  {revealedWebhookUrl.url}
                </div>
                <button
                  onClick={() => { navigator.clipboard?.writeText(revealedWebhookUrl.url); showToast('Webhook URL copied', 'success'); }}
                  style={{
                    padding: '4px 10px', background: 'var(--accent-teal)20',
                    border: '1px solid var(--accent-teal)', color: 'var(--accent-teal)',
                    cursor: 'pointer', fontSize: '0.75rem', marginRight: '8px',
                  }}
                >
                  Copy
                </button>
                <button
                  onClick={() => setRevealedWebhookUrl(null)}
                  style={{
                    padding: '4px 10px', background: 'transparent',
                    border: '1px solid var(--border-subtle)', color: 'var(--text-dim)',
                    cursor: 'pointer', fontSize: '0.75rem',
                  }}
                >
                  Dismiss
                </button>
              </div>
            )}

            {loadingIncoming ? (
              <div style={{ color: 'var(--text-muted)', padding: '10px', background: 'var(--bg-elevated)' }}>
                Loading webhooks...
              </div>
            ) : (
              <>
                {incomingWebhooks.map(hook => (
                  <div key={hook.id} style={{
                    padding: '10px 12px', marginBottom: '8px',
                    background: 'var(--bg-elevated)', border: '1px solid var(--border-subtle)',
                  }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <div>
                        <span style={{ color: 'var(--text-primary)', fontWeight: 500 }}>{hook.name}</span>
                        <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                          Created {new Date(hook.created_at).toLocaleDateString()}
                          {hook.last_used_at && ` • Last used ${new Date(hook.last_used_at).toLocaleDateString()}`}
                        </div>
                      </div>
                      <button
                        onClick={() => handleDeleteIncomingWebhook(hook.id)}
                        style={{
                          padding: '4px 8px', background: 'var(--bg-surface)',
                          border: '1px solid var(--accent-red)', color: 'var(--accent-red)',
                          cursor: 'pointer', fontSize: '0.75rem',
                        }}
                      >
                        Delete
                      </button>
                    </div>
                  </div>
                ))}

                {showAddIncoming ? (
                  <div style={{ padding: '12px', background: 'var(--bg-elevated)', border: '1px solid var(--accent-teal)', marginBottom: '8px' }}>
                    <input
                      type="text"
                      placeholder="Webhook name (e.g., GitHub Alerts)"
                      value={newIncomingName}
                      onChange={(e) => setNewIncomingName(e.target.value)}
                      onKeyDown={(e) => e.key === 'Enter' && handleCreateIncomingWebhook()}
                      style={{
                        width: '100%', padding: '8px', boxSizing: 'border-box',
                        background: 'var(--bg-surface)', border: '1px solid var(--border-subtle)',
                        color: 'var(--text-primary)', fontFamily: 'monospace', fontSize: '0.85rem',
                        marginBottom: '8px',
                      }}
                    />
                    <div style={{ display: 'flex', gap: '8px' }}>
                      <button
                        onClick={() => { setShowAddIncoming(false); setNewIncomingName(''); }}
                        style={{
                          flex: 1, padding: '8px', background: 'transparent',
                          border: '1px solid var(--border-subtle)', color: 'var(--text-dim)', cursor: 'pointer', fontSize: '0.85rem',
                        }}
                      >
                        Cancel
                      </button>
                      <button
                        onClick={handleCreateIncomingWebhook}
                        style={{
                          flex: 1, padding: '8px', background: 'var(--accent-teal)20',
                          border: '1px solid var(--accent-teal)', color: 'var(--accent-teal)', cursor: 'pointer', fontSize: '0.85rem',
                        }}
                      >
                        Create Webhook
                      </button>
                    </div>
                  </div>
                ) : incomingWebhooks.length < 10 && (
                  <button
                    onClick={() => setShowAddIncoming(true)}
                    style={{
                      width: '100%', padding: '10px', textAlign: 'left',
                      background: 'var(--bg-elevated)', border: '1px dashed var(--border-subtle)',
                      color: 'var(--text-dim)', cursor: 'pointer', fontFamily: 'monospace', fontSize: '0.8rem',
                      display: 'flex', alignItems: 'center', gap: '8px',
                    }}
                  >
                    <span>+</span> Create incoming webhook
                  </button>
                )}

                {incomingWebhooks.length === 0 && !showAddIncoming && (
                  <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginTop: '4px' }}>
                    Accept posts from Discord-compatible services (GitHub, Grafana, etc.)
                  </div>
                )}
              </>
            )}
          </div>
        )}

        <div style={{ display: 'flex', gap: '12px' }}>
          <button onClick={onClose} disabled={encrypting} style={{
            flex: 1, padding: '12px', background: 'transparent',
            border: '1px solid var(--border-primary)', color: encrypting ? 'var(--text-muted)' : 'var(--text-dim)',
            cursor: encrypting ? 'not-allowed' : 'pointer', fontFamily: 'monospace',
          }}>CANCEL</button>
          <button onClick={handleSave} disabled={encrypting} style={{
            flex: 1, padding: '12px', background: encrypting ? 'transparent' : 'var(--accent-teal)20',
            border: '1px solid var(--accent-teal)', color: encrypting ? 'var(--text-muted)' : 'var(--accent-teal)',
            cursor: encrypting ? 'not-allowed' : 'pointer', fontFamily: 'monospace',
          }}>SAVE</button>
        </div>
      </div>
    </div>
  );
};

export default WaveSettingsModal;
