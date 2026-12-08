import React, { useState, useEffect, useCallback } from 'react';
import { LoadingSpinner, GlowText } from '../ui/SimpleComponents.jsx';
import { formatError, CONFIRM_DIALOG } from '../../../messages.js';
import BotDetailsModal from './BotDetailsModal.jsx';
import { T } from '../../config/terminology.js';
import CollapsibleSection from '../ui/CollapsibleSection.jsx';

const BotsAdminPanel = ({ fetchAPI, showToast, isMobile, isOpen, onToggle }) => {
  // Its posting-tokens section collapses like the rest of Settings (v2.116.0).
  const [openGroup, setOpenGroup] = useState(null);
  const toggleGroup = (g) => setOpenGroup(prev => prev === g ? null : g);
  const [bots, setBots] = useState([]);
  const [loading, setLoading] = useState(true);
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [showDetailsModal, setShowDetailsModal] = useState(false);
  const [showApiKeyModal, setShowApiKeyModal] = useState(false);
  const [selectedBot, setSelectedBot] = useState(null);
  const [newApiKey, setNewApiKey] = useState(null);
  // The bot whose old key still works beside the new one (v2.146.1).
  const [oldKeyBotId, setOldKeyBotId] = useState(null);
  // The revision of the key shown, named when retiring the old one (2026-12).
  const [newKeyRevision, setNewKeyRevision] = useState(null);
  const [newWebhookSecret, setNewWebhookSecret] = useState(null);
  const [postingTokens, setPostingTokens] = useState([]);

  // Form state
  const [botName, setBotName] = useState('');
  const [botDescription, setBotDescription] = useState('');
  const [enableWebhook, setEnableWebhook] = useState(false);

  // Load bots
  const loadBots = useCallback(async () => {
    try {
      setLoading(true);
      const [botsData, tokensData] = await Promise.all([
        fetchAPI('/admin/bots'),
        fetchAPI('/admin/posting-tokens'),
      ]);
      setBots(botsData.bots || []);
      setPostingTokens(tokensData.tokens || []);
    } catch (err) {
      showToast(err.message || formatError('Failed to load bots'), 'error');
    } finally {
      setLoading(false);
    }
  }, [fetchAPI, showToast]);

  useEffect(() => {
    if (isOpen) loadBots();
  }, [isOpen, loadBots]);

  // Create bot
  const handleCreateBot = async () => {
    if (!botName || botName.length < 3) {
      showToast('Bot name must be at least 3 characters', 'error');
      return;
    }

    try {
      const data = await fetchAPI('/admin/bots', {
        method: 'POST',
        body: { name: botName, description: botDescription, enableWebhook },
      });

      // Show API key modal with the new key
      setNewApiKey(data.bot.apiKey);
      setNewWebhookSecret(data.bot.webhookSecret || null);
      setShowApiKeyModal(true);
      setShowCreateModal(false);

      // Reset form
      setBotName('');
      setBotDescription('');
      setEnableWebhook(false);

      loadBots();
      showToast(`Bot "${data.bot.name}" created`, 'success');
    } catch (err) {
      showToast(err.message || formatError('Failed to create bot'), 'error');
    }
  };

  // Update bot status
  const handleUpdateStatus = async (botId, status) => {
    try {
      await fetchAPI(`/admin/bots/${botId}`, {
        method: 'PATCH',
        body: { status },
      });
      showToast(`Bot ${status}`, 'success');
      loadBots();
    } catch (err) {
      showToast(err.message || formatError('Failed to update bot'), 'error');
    }
  };

  // Delete bot
  const handleDeleteBot = async (botId, botName) => {
    if (!confirm(CONFIRM_DIALOG.deleteBot(botName))) return;

    try {
      await fetchAPI(`/admin/bots/${botId}`, { method: 'DELETE' });
      showToast(`Bot "${botName}" deleted`, 'success');
      loadBots();
    } catch (err) {
      showToast(err.message || formatError('Failed to delete bot'), 'error');
    }
  };

  // Regenerate API key
  const handleRegenerateKey = async (botId) => {
    if (!confirm(CONFIRM_DIALOG.regenerateBotKey)) return;

    try {
      const data = await fetchAPI(`/admin/bots/${botId}/regenerate`, { method: 'POST' });
      setNewApiKey(data.apiKey);
      setOldKeyBotId(data.oldKeyActive ? botId : null);
      setNewKeyRevision(data.revision || null);
      setNewWebhookSecret(null);
      setShowApiKeyModal(true);
      showToast('API key regenerated', 'success');
    } catch (err) {
      showToast(err.message || formatError('Failed to regenerate key'), 'error');
    }
  };

  // View bot details
  const handleViewDetails = async (botId) => {
    try {
      const data = await fetchAPI(`/admin/bots/${botId}`);
      setSelectedBot(data.bot);
      setShowDetailsModal(true);
    } catch (err) {
      showToast(err.message || formatError('Failed to load bot details'), 'error');
    }
  };

  return (
    <CollapsibleSection title="BOTS & WEBHOOKS" isOpen={isOpen} onToggle={onToggle} isMobile={isMobile}>
        {loading ? (
          <div style={{ color: 'var(--text-dim)', textAlign: 'center', padding: '20px' }}>
            Loading bots...
          </div>
        ) : (
          <>
            {/* Info */}
            <div style={{ color: 'var(--text-dim)', fontSize: '0.75rem', marginBottom: '12px' }}>
              Bots can post messages to {T.waves} via API. Each bot has a unique API key and optional webhook URL.
            </div>

            {/* Create button */}
            <div style={{ marginBottom: '16px' }}>
              <button
                onClick={() => setShowCreateModal(true)}
                style={{
                  padding: isMobile ? '10px 16px' : '8px 14px',
                  minHeight: isMobile ? '44px' : 'auto',
                  background: 'var(--accent-teal)20',
                  border: '1px solid var(--accent-teal)',
                  color: 'var(--accent-teal)',
                  cursor: 'pointer',
                  fontFamily: 'monospace',
                  fontSize: isMobile ? '0.85rem' : '0.8rem',
                }}
              >
                + CREATE BOT
              </button>
            </div>

            {/* Bots list */}
            {bots.length === 0 ? (
              <div style={{ color: 'var(--text-muted)', textAlign: 'center', padding: '20px' }}>
                No bots created yet
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                {bots.map(bot => (
                  <div
                    key={bot.id}
                    style={{
                      padding: '12px',
                      background: 'var(--bg-surface)',
                      border: `1px solid ${bot.status === 'active' ? 'var(--accent-green)40' : 'var(--text-dim)40'}`,
                      display: 'flex',
                      flexDirection: isMobile ? 'column' : 'row',
                      gap: '12px',
                      justifyContent: 'space-between',
                    }}
                  >
                    <div style={{ flex: 1 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '4px' }}>
                        <span style={{ color: 'var(--text-primary)', fontSize: '0.85rem', fontWeight: 500 }}>
                          {bot.name}
                        </span>
                        <span style={{
                          padding: '2px 6px',
                          fontSize: '0.65rem',
                          background: bot.status === 'active' ? 'var(--accent-green)20' : 'var(--text-dim)20',
                          color: bot.status === 'active' ? 'var(--accent-green)' : 'var(--text-dim)',
                          border: `1px solid ${bot.status === 'active' ? 'var(--accent-green)' : 'var(--text-dim)'}`,
                        }}>
                          {bot.status.toUpperCase()}
                        </span>
                      </div>
                      {bot.description && (
                        <div style={{ color: 'var(--text-secondary)', fontSize: '0.7rem', marginBottom: '6px' }}>
                          {bot.description}
                        </div>
                      )}
                      <div style={{ color: 'var(--text-dim)', fontSize: '0.65rem' }}>
                        Owner: {bot.owner_name} (@{bot.owner_handle}) •
                        Pings: {bot.total_pings} •
                        API Calls: {bot.total_api_calls}
                      </div>
                      {bot.wave_count > 0 && (
                        <div style={{ color: 'var(--text-muted)', fontSize: '0.65rem', marginTop: '4px' }}>
                          Waves: {bot.wave_titles || `${bot.wave_count} ${T.wave}(s)`}
                        </div>
                      )}
                    </div>

                    <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'flex-start' }}>
                      <button
                        onClick={() => handleViewDetails(bot.id)}
                        style={{
                          padding: '6px 10px',
                          background: 'var(--accent-purple)20',
                          border: '1px solid var(--accent-purple)',
                          color: 'var(--accent-purple)',
                          cursor: 'pointer',
                          fontSize: '0.7rem',
                        }}
                      >
                        DETAILS
                      </button>
                      <button
                        onClick={() => handleRegenerateKey(bot.id)}
                        style={{
                          padding: '6px 10px',
                          background: 'var(--accent-amber)20',
                          border: '1px solid var(--accent-amber)',
                          color: 'var(--accent-amber)',
                          cursor: 'pointer',
                          fontSize: '0.7rem',
                        }}
                      >
                        REGEN KEY
                      </button>
                      {bot.status === 'active' && (
                        <button
                          onClick={() => handleUpdateStatus(bot.id, 'suspended')}
                          style={{
                            padding: '6px 10px',
                            background: 'transparent',
                            border: '1px solid var(--accent-orange)',
                            color: 'var(--accent-orange)',
                            cursor: 'pointer',
                            fontSize: '0.7rem',
                          }}
                        >
                          SUSPEND
                        </button>
                      )}
                      {bot.status === 'suspended' && (
                        <button
                          onClick={() => handleUpdateStatus(bot.id, 'active')}
                          style={{
                            padding: '6px 10px',
                            background: 'var(--accent-green)20',
                            border: '1px solid var(--accent-green)',
                            color: 'var(--accent-green)',
                            cursor: 'pointer',
                            fontSize: '0.7rem',
                          }}
                        >
                          ACTIVATE
                        </button>
                      )}
                      <button
                        onClick={() => handleDeleteBot(bot.id, bot.name)}
                        style={{
                          padding: '6px 10px',
                          background: 'transparent',
                          border: '1px solid var(--status-error)',
                          color: 'var(--status-error)',
                          cursor: 'pointer',
                          fontSize: '0.7rem',
                        }}
                      >
                        DELETE
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </>
        )}

      {/* Posting Tokens Section */}
      {postingTokens.length > 0 && (
        <CollapsibleSection title="WAVE POSTING TOKENS" badge={String(postingTokens.length)} isOpen={openGroup === 'tokens'} onToggle={() => toggleGroup('tokens')} isMobile={isMobile}>
          <div style={{ color: 'var(--text-dim)', fontSize: '0.75rem', marginBottom: '12px' }}>
            Per-{T.wave} tokens created by {T.wave} owners. Each token is locked to its {T.wave} — it cannot post to any other {T.wave}.
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            {postingTokens.map(token => (
              <div key={token.id} style={{
                padding: '10px 12px',
                background: 'var(--bg-surface)',
                border: '1px solid var(--border-subtle)',
                display: 'flex', flexDirection: isMobile ? 'column' : 'row',
                gap: '10px', justifyContent: 'space-between', alignItems: isMobile ? 'flex-start' : 'center',
              }}>
                <div style={{ flex: 1 }}>
                  <div style={{ color: 'var(--text-primary)', fontSize: '0.8rem', marginBottom: '3px' }}>
                    {token.name}
                  </div>
                  <div style={{ color: 'var(--accent-amber)', fontSize: '0.75rem', marginBottom: '3px' }}>
                    → {token.wave_title || `Unknown ${T.Wave}`}
                  </div>
                  <div style={{ color: 'var(--text-muted)', fontSize: '0.65rem' }}>
                    Owner: @{token.creator_handle} •{' '}
                    Created: {new Date(token.created_at).toLocaleDateString()} •{' '}
                    {token.last_used_at ? `Last used: ${new Date(token.last_used_at).toLocaleDateString()}` : 'Never used'}
                  </div>
                </div>
                <button
                  onClick={async () => {
                    if (!window.confirm(`Revoke posting token "${token.name}"? Any scripts using it will stop working.`)) return;
                    try {
                      await fetchAPI(`/admin/posting-tokens/${token.id}`, { method: 'DELETE' });
                      showToast('Posting token revoked', 'success');
                      setPostingTokens(prev => prev.filter(t => t.id !== token.id));
                    } catch (err) {
                      showToast(err.message || 'Failed to revoke token', 'error');
                    }
                  }}
                  style={{
                    padding: '6px 10px', background: 'transparent',
                    border: '1px solid var(--status-error)', color: 'var(--status-error)',
                    cursor: 'pointer', fontSize: '0.7rem', whiteSpace: 'nowrap',
                  }}
                >
                  REVOKE
                </button>
              </div>
            ))}
          </div>
        </CollapsibleSection>
      )}

      {/* Create Bot Modal */}
      {showCreateModal && (
        <div style={{
          position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.9)',
          display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 100, padding: '20px',
        }} onClick={() => setShowCreateModal(false)}>
          <div style={{
            width: '100%', maxWidth: '500px',
            background: 'linear-gradient(135deg, var(--bg-base), var(--bg-surface))',
            border: '2px solid var(--accent-teal)80', padding: isMobile ? '20px' : '24px',
          }} onClick={(e) => e.stopPropagation()}>
            <div style={{ marginBottom: '20px' }}>
              <GlowText color="var(--accent-teal)" size={isMobile ? '1rem' : '1.1rem'}>Create Bot</GlowText>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
            <div>
              <label style={{ display: 'block', color: 'var(--text-dim)', fontSize: '0.75rem', marginBottom: '6px' }}>
                BOT NAME *
              </label>
              <input
                type="text"
                value={botName}
                onChange={(e) => setBotName(e.target.value)}
                placeholder="e.g., GitHub Notifier"
                maxLength={50}
                style={{
                  width: '100%',
                  padding: '10px',
                  background: 'var(--bg-elevated)',
                  border: '1px solid var(--border-secondary)',
                  color: 'var(--text-primary)',
                  fontSize: '0.85rem',
                }}
              />
            </div>

            <div>
              <label style={{ display: 'block', color: 'var(--text-dim)', fontSize: '0.75rem', marginBottom: '6px' }}>
                DESCRIPTION
              </label>
              <textarea
                value={botDescription}
                onChange={(e) => setBotDescription(e.target.value)}
                placeholder="What does this bot do?"
                maxLength={500}
                rows={3}
                style={{
                  width: '100%',
                  padding: '10px',
                  background: 'var(--bg-elevated)',
                  border: '1px solid var(--border-secondary)',
                  color: 'var(--text-primary)',
                  fontSize: '0.85rem',
                  resize: 'vertical',
                }}
              />
            </div>

            <div>
              <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={enableWebhook}
                  onChange={(e) => setEnableWebhook(e.target.checked)}
                />
                <span style={{ color: 'var(--text-primary)', fontSize: '0.8rem' }}>
                  Enable webhook endpoint
                </span>
              </label>
              {enableWebhook && (
                <div style={{ color: 'var(--text-dim)', fontSize: '0.7rem', marginTop: '4px', marginLeft: '24px' }}>
                  A webhook secret will be generated for secure external integrations
                </div>
              )}
            </div>

            <div style={{ display: 'flex', gap: '10px', justifyContent: 'flex-end' }}>
              <button
                onClick={() => setShowCreateModal(false)}
                style={{
                  padding: '10px 16px',
                  background: 'transparent',
                  border: '1px solid var(--border-primary)',
                  color: 'var(--text-secondary)',
                  cursor: 'pointer',
                }}
              >
                CANCEL
              </button>
              <button
                onClick={handleCreateBot}
                style={{
                  padding: '10px 16px',
                  background: 'var(--accent-teal)',
                  border: '1px solid var(--accent-teal)',
                  color: 'var(--bg-primary)',
                  cursor: 'pointer',
                  fontWeight: 500,
                }}
              >
                CREATE BOT
              </button>
            </div>
            </div>
          </div>
        </div>
      )}

      {/* API Key Display Modal */}
      {showApiKeyModal && newApiKey && (
        <div style={{
          position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.9)',
          display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 100, padding: '20px',
        }} onClick={() => {
          setShowApiKeyModal(false);
          setNewApiKey(null);
          setOldKeyBotId(null);
          setNewWebhookSecret(null);
        }}>
          <div style={{
            width: '100%', maxWidth: '550px',
            background: 'linear-gradient(135deg, var(--bg-base), var(--bg-surface))',
            border: '2px solid var(--accent-orange)80', padding: isMobile ? '20px' : '24px',
          }} onClick={(e) => e.stopPropagation()}>
            <div style={{ marginBottom: '20px' }}>
              <GlowText color="var(--accent-orange)" size={isMobile ? '1rem' : '1.1rem'}>⚠️ Save Your API Key</GlowText>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
            <div style={{ color: 'var(--accent-orange)', fontSize: '0.85rem', fontWeight: 500 }}>
              This API key will only be shown once. Save it securely!
            </div>

            {oldKeyBotId && (
              <div style={{ color: 'var(--text-secondary)', fontSize: '0.8rem' }}>
                The old key keeps working until the bot first uses this one. If the old key leaked, retire it now.
                <button
                  onClick={async () => {
                    try {
                      // Names the key shown, by its revision (2026-12).
                      await fetchAPI(`/admin/bots/${oldKeyBotId}/regenerate/confirm`, { method: 'POST', body: { revision: newKeyRevision } });
                      setOldKeyBotId(null);
                      showToast('Old key retired', 'success');
                    } catch (err) {
                      showToast(err.message || formatError('Failed to retire the old key'), 'error');
                    }
                  }}
                  style={{
                    display: 'block', marginTop: '8px', padding: '8px 12px',
                    background: 'var(--accent-orange)20', border: '1px solid var(--accent-orange)',
                    color: 'var(--accent-orange)', cursor: 'pointer', fontSize: '0.75rem',
                  }}
                >
                  RETIRE OLD KEY NOW
                </button>
              </div>
            )}

            <div>
              <label style={{ display: 'block', color: 'var(--text-dim)', fontSize: '0.75rem', marginBottom: '6px' }}>
                API KEY
              </label>
              <div style={{
                padding: '12px',
                background: 'var(--bg-elevated)',
                border: '1px solid var(--accent-teal)',
                color: 'var(--accent-teal)',
                fontSize: '0.8rem',
                wordBreak: 'break-all',
                fontFamily: 'monospace',
              }}>
                {newApiKey}
              </div>
              <button
                onClick={() => {
                  navigator.clipboard.writeText(newApiKey);
                  showToast('API key copied!', 'success');
                }}
                style={{
                  marginTop: '8px',
                  padding: '8px 12px',
                  background: 'var(--accent-teal)20',
                  border: '1px solid var(--accent-teal)',
                  color: 'var(--accent-teal)',
                  cursor: 'pointer',
                  fontSize: '0.75rem',
                }}
              >
                COPY KEY
              </button>
            </div>

            {newWebhookSecret && (
              <div>
                <label style={{ display: 'block', color: 'var(--text-dim)', fontSize: '0.75rem', marginBottom: '6px' }}>
                  WEBHOOK SECRET
                </label>
                <div style={{
                  padding: '12px',
                  background: 'var(--bg-elevated)',
                  border: '1px solid var(--accent-purple)',
                  color: 'var(--accent-purple)',
                  fontSize: '0.8rem',
                  wordBreak: 'break-all',
                  fontFamily: 'monospace',
                }}>
                  {newWebhookSecret}
                </div>
                <button
                  onClick={() => {
                    navigator.clipboard.writeText(newWebhookSecret);
                    showToast('Webhook secret copied!', 'success');
                  }}
                  style={{
                    marginTop: '8px',
                    padding: '8px 12px',
                    background: 'var(--accent-purple)20',
                    border: '1px solid var(--accent-purple)',
                    color: 'var(--accent-purple)',
                    cursor: 'pointer',
                    fontSize: '0.75rem',
                  }}
                >
                  COPY SECRET
                </button>
              </div>
            )}

            <div style={{ color: 'var(--text-dim)', fontSize: '0.75rem' }}>
              Use this key in your bot's Authorization header:
              <code style={{
                display: 'block',
                marginTop: '8px',
                padding: '8px',
                background: 'var(--bg-elevated)',
                fontSize: '0.7rem',
              }}>
                Authorization: Bearer {newApiKey.substring(0, 20)}...
              </code>
            </div>

            <button
              onClick={() => {
                setShowApiKeyModal(false);
                setNewApiKey(null);
                setOldKeyBotId(null);
                setNewWebhookSecret(null);
              }}
              style={{
                padding: '10px 16px',
                background: 'var(--accent-green)',
                border: '1px solid var(--accent-green)',
                color: 'var(--bg-primary)',
                cursor: 'pointer',
                fontWeight: 500,
              }}
            >
              I'VE SAVED IT
            </button>
            </div>
          </div>
        </div>
      )}

      {/* Bot Details Modal */}
      {showDetailsModal && selectedBot && (
        <BotDetailsModal
          bot={selectedBot}
          onClose={() => {
            setShowDetailsModal(false);
            setSelectedBot(null);
          }}
          fetchAPI={fetchAPI}
          showToast={showToast}
          isMobile={isMobile}
          onUpdate={loadBots}
        />
      )}
    </CollapsibleSection>
  );
};

// Bot Details Modal Component (separate for complexity management)
export default BotsAdminPanel;
