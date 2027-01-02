import React, { useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo } from 'react';
import { useE2EE } from '../../../e2ee-context.jsx';
import { useVoiceCall } from '../../hooks/useVoiceCall.js';
import { usePullToRefresh } from '../../hooks/usePullToRefresh.js';
import { useSystemBack } from '../../hooks/useSystemBack.js';
import { SUCCESS, EMPTY, CONFIRM, CONFIRM_DIALOG, formatError, GHOST_PROTOCOL, KEY_FINGERPRINT } from '../../../messages.js';
import { PersonKey, KeyStandingBadge } from '../ui/KeyFingerprint.jsx';
import { waveAudience, BASE_URL, canAccess } from '../../config/constants.js';
import { Avatar, GlowText, PrivacyBadge, LoadingSpinner } from '../ui/SimpleComponents.jsx';
import { PartialEncryptionBanner, KeyChangeNotice, RekeyPendingNotice, UnreadableKeyNotice } from '../../../e2ee-components.jsx';
import ImageLightbox from '../ui/ImageLightbox.jsx';
import Message from '../messages/Message.jsx';
import DeleteConfirmModal from './DeleteConfirmModal.jsx';
import ReportModal from '../reports/ReportModal.jsx';
// BurstModal removed in v2.38.0 — replaced by ThreadPanel
import InviteToWaveModal from './InviteToWaveModal.jsx';
import WaveAudienceModal from './WaveAudienceModal.jsx';
import InviteFederatedModal from './InviteFederatedModal.jsx';
import { createPlexUrl } from '../media/PlexEmbed.jsx';
import WatchPartyBanner from '../media/WatchPartyBanner.jsx';
import WaveContextBar from './WaveContextBar.jsx';
import { plainText } from '../../utils/plainText.js';
import { messageText } from '../../utils/html.js';
import EventDetailModal from '../calendar/EventDetailModal.jsx';
import EventCreateModal from '../calendar/EventCreateModal.jsx';
import { uploadFile, deliverUpload, registerUploadTarget } from '../../utils/uploads.js';
import { registerAttachments, uploadPathsIn } from '../../utils/attachments.js';
import { effectiveTtl, nextExpiry, expireDue, ttlLabel } from '../../utils/expiry.js';
import { mediaEmbedHtml } from '../../utils/embed.js';
import MessageComposer from '../compose/MessageComposer.jsx';
import { T } from '../../config/terminology.js';
import { sealPing, pingSeal } from '../../utils/sealPing.js';
import { removeWaveEncryption } from '../../utils/removeWaveEncryption.js';
import { parseRollCommand, rollFallback } from '../../utils/diceCommand.js';
import { rememberRoll } from '../../utils/rolls.js';
import { DiceTray, TableSettingsModal, RollLogModal } from '../ttrpg/TtrpgModals.jsx';
import TablePanel from '../ttrpg/TablePanel.jsx';
import { listTableDocs, onTableDocUpdated } from '../../utils/tableDocs.js';
import { latestSummon } from '../../ttrpg/map.js';
import RulesPanel from '../ttrpg/SrdBrowser.jsx';
import { plainText as plainTextOf } from '../../utils/plainText.js';
import { useIsCongested } from '../../hooks/useNetworkStatus.js';
import { lazyComponent } from '../../utils/lazyComponent.jsx';

// Tools opened from a wave load when first used (v2.107.0).
const WaveSettingsModal = lazyComponent(() => import('./WaveSettingsModal.jsx'), { renderIf: (p) => p.isOpen });
const MediaRecorder = lazyComponent(() => import('../media/MediaRecorder.jsx'));
const CameraCapture = lazyComponent(() => import('../media/CameraCapture.jsx'));
const PlexBrowserModal = lazyComponent(() => import('../media/PlexBrowserModal.jsx'));
const GifSearchModal = lazyComponent(() => import('../search/GifSearchModal.jsx'));

// LiveKit (~130 KB compressed) arrives with the call UI, not with the app: it
// was preloaded on every launch, ahead of the text people opened the app for,
// for a feature most sessions never use (v2.106.0).
const CallModal = React.lazy(() => import('../calls/CallModal.jsx'));
import LiveBroadcastBar from '../broadcast/LiveBroadcastBar.jsx';
import { withGroupScope } from '../../utils/groupScope.jsx';
import { askConfirm } from '../../utils/askConfirm.jsx';
import { authorNodeOf, inPeopleList, isOwnPing, sameAuthor } from '../../utils/people.js';
const GoLiveModal = lazyComponent(() => import('../broadcast/GoLiveModal.jsx'));

const WaveView = ({ wave, onBack, fetchAPI, showToast, currentUser, groups, onWaveUpdate, isMobile, sendWSMessage, typingUsers, reloadTrigger, contacts, contactRequests, sentContactRequests, onRequestsChange, onContactsChange, blockedUsers, mutedUsers, onBlockUser, onUnblockUser, onMuteUser, onUnmuteUser, onBlockedMutedChange, onShowProfile, onFocusPing, onNavigateToWave, scrollToMessageId, onScrollToMessageComplete, federationEnabled, activeWatchParty, onJoinWatchParty, onEndWatchParty, onOpenWatchParty, onWatchPartiesChange, onOpenThread, moveSource, onStartMove, onCompleteMove, onNewWaveWithPeople, onToggleMute, activeCall }) => {
  // E2EE context
  const e2ee = useE2EE();

  // Voice call hook (v2.4.0 - LiveKit)
  const voiceCall = useVoiceCall(wave?.id);
  // Calls are held back on a slow connection (v2.106.0): LiveKit and its media
  // would compete with the text for the little bandwidth there is, and a call on
  // such a link fails anyway. A call already in progress is never cut off.
  const congested = useIsCongested();
  const callsHeldBack = congested && voiceCall.connectionState === 'disconnected';
  const openCallModal = () => {
    if (callsHeldBack) {
      showToast('Calls are unavailable on a slow connection. Text still works.', 'error');
      return;
    }
    setShowCallModal(true);
    // The modal takes over a wave call's connection from the dock. A voice
    // channel's stays in the dock: hiding it would drop you from the room.
    if (voiceCall.isDocked && !voiceCall.voiceChannel) {
      voiceCall.hideDock(); // Hide dock when opening modal
    }
  };

  const [waveData, setWaveData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [selectedEvent, setSelectedEvent] = useState(null); // event opened from the banner (v2.71.0)
  const [showEventCreate, setShowEventCreate] = useState(false); // create in-wave (v2.72.0)
  const [editEvent, setEditEvent] = useState(null); // edit in-wave (v2.90.1)
  const [eventsReload, setEventsReload] = useState(0);
  const [pinsReload, setPinsReload] = useState(0);
  const [replyingTo, setReplyingTo] = useState(null);
  // Expiring pings (v2.122.0): the sender's choice for this wave, in seconds.
  // It stays until changed, so a run of pings gets the same timer, and is
  // forgotten on leaving the wave.
  const [pingExpiry, setPingExpiry] = useState(null);
  useEffect(() => { setPingExpiry(null); }, [wave?.id]);

  // Take an expiring ping off the screen at its time, rather than when the
  // server's sweep next says so. One timer, for whichever is due first.
  useEffect(() => {
    const due = nextExpiry(waveData?.all_messages);
    if (due == null) return undefined;
    const t = setTimeout(() => setWaveData(prev => expireDue(prev)), Math.min(Math.max(0, due - Date.now()) + 50, 2 ** 31 - 1));
    return () => clearTimeout(t);
  }, [waveData?.all_messages]);
  const [newMessage, setNewMessage] = useState('');
  const [collapsed, setCollapsed] = useState(() => {
    // Load collapsed state from localStorage per wave
    try {
      const saved = localStorage.getItem(`farhold_collapsed_${wave.id}`);
      return saved ? JSON.parse(saved) : {};
    } catch (e) {
      return {};
    }
  });
  // Content collapse state (v2.23.0 - for message body, separate from thread collapse)
  const [contentCollapsed, setContentCollapsed] = useState(() => {
    try {
      const saved = localStorage.getItem(`farhold_content_collapsed_${wave.id}`);
      return saved ? JSON.parse(saved) : {};
    } catch (e) {
      return {};
    }
  });
  const [showSettings, setShowSettings] = useState(false);
  const [showAudience, setShowAudience] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [messageToDelete, setMessageToDelete] = useState(null);
  const [showGifSearch, setShowGifSearch] = useState(false);
  const [showMentionPicker, setShowMentionPicker] = useState(false);
  const [mentionSearch, setMentionSearch] = useState('');
  const [mentionIndex, setMentionIndex] = useState(0);
  const [mentionStartPos, setMentionStartPos] = useState(null);
  const [showParticipants, setShowParticipants] = useState(false);
  const [editingMessageId, setEditingMessageId] = useState(null);
  const [editContent, setEditContent] = useState('');
  const [requestModalParticipant, setRequestModalParticipant] = useState(null);
  const [uploading, setUploading] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [hasMoreMessages, setHasMoreMessages] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [reportTarget, setReportTarget] = useState(null); // { type, targetId, targetPreview }
  const [showFederateModal, setShowFederateModal] = useState(false);
  const [showInviteModal, setShowInviteModal] = useState(false);
  const [decryptionErrors, setDecryptionErrors] = useState({}); // Track pings that failed to decrypt
  const [editingTopic, setEditingTopic] = useState(false);
  const [topicDraft, setTopicDraft] = useState('');
  const [decryptingWave, setDecryptingWave] = useState(false); // Wave decryption in progress
  const [showWaveMenu, setShowWaveMenu] = useState(false); // Wave header actions menu
  const [showCallModal, setShowCallModal] = useState(false); // Voice/Video call modal
  const [showGoLive, setShowGoLive] = useState(false); // live broadcast (v2.109.0)
  // Opt-in instance feature; the flags are cached per node since v2.107.0.
  const broadcastsEnabled = (() => {
    try { return JSON.parse(localStorage.getItem('farhold_instance_features') || '{}').broadcasts === true; } catch { return false; }
  })();
  // Tabletop role-playing (v2.158.0): opt-in instance feature; a wave is a table when set up as one.
  const ttrpgEnabled = (() => {
    try { return JSON.parse(localStorage.getItem('farhold_instance_features') || '{}').ttrpg === true; } catch { return false; }
  })();
  const [table, setTable] = useState(null);
  const [tableCanManage, setTableCanManage] = useState(false);
  const [ttrpgModal, setTtrpgModal] = useState(null); // 'dice' | 'settings' | 'log' | null
  const [showRules, setShowRules] = useState(false); // the rules reference (v2.161.0)
  // The table panel (v2.169.0): sheets, encounter, map and handouts in one.
  // null when closed; { tab, n } asks it for a tab (see TablePanel).
  const [tablePanel, setTablePanel] = useState(null);
  const openTablePanel = useCallback((tab = null) => {
    setShowRules(false);
    setTablePanel(p => ({ tab, n: (p?.n || 0) + 1 }));
  }, []);
  useEffect(() => { setTablePanel(null); setShowRules(false); }, [wave?.id]);
  const sheetWave = useMemo(() => ({ id: wave?.id, encrypted: !!waveData?.encrypted }), [wave?.id, waveData?.encrypted]);
  const loadTable = useCallback(async () => {
    if (!ttrpgEnabled || !wave?.id) { setTable(null); setTableCanManage(false); return; }
    try {
      const data = await fetchAPI(`/waves/${encodeURIComponent(wave.id)}/table`);
      setTable(data.table || null);
      setTableCanManage(!!data.canManage);
    } catch { setTable(null); setTableCanManage(false); }
  }, [ttrpgEnabled, wave?.id, fetchAPI]);
  useEffect(() => { loadTable(); }, [loadTable]);
  useEffect(() => {
    const onChanged = (e) => { if (e.detail?.waveId === wave?.id) loadTable(); };
    window.addEventListener('cortex:wave-table-updated', onChanged);
    return () => window.removeEventListener('cortex:wave-table-updated', onChanged);
  }, [wave?.id, loadTable]);
  // Brought to a map by the GM (v2.174.0). A summons is in the map itself
  // (see latestSummon). A live one brings every open tab; on opening the
  // wave, one from the last few hours brings this device if it hasn't been
  // brought by it already (remembered on the device).
  const isTable = !!table;
  const e2eeForSummon = useRef(e2ee); e2eeForSummon.current = e2ee;
  const summonHandled = useRef('');
  const checkSummon = useCallback(async (live) => {
    if (!isTable || !wave?.id || !currentUser?.id) return;
    try {
      const s = latestSummon(await listTableDocs(fetchAPI, e2eeForSummon.current, wave.id, 'map'));
      if (!s || s.summon.by === currentUser.id || summonHandled.current >= s.summon.at) return;
      const key = `cortex-map-summon:${currentUser.id}:${wave.id}`;
      let seen = ''; try { seen = localStorage.getItem(key) || ''; } catch { /* private mode */ }
      summonHandled.current = s.summon.at;
      if (!live && seen >= s.summon.at) return;
      try { if (s.summon.at > seen) localStorage.setItem(key, s.summon.at); } catch { /* private mode */ }
      setShowRules(false);
      setTablePanel(p => ({ tab: 'map', mapId: s.mapId, view: s.summon.view || null, n: (p?.n || 0) + 1 }));
      showToast?.(`📍 The GM brought everyone to ${plainText(s.name)}`, 'info');
    } catch { /* tried again on the next change */ }
  }, [isTable, wave?.id, currentUser?.id, fetchAPI, e2ee?.isUnlocked]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { summonHandled.current = ''; }, [wave?.id]);
  useEffect(() => { checkSummon(false); }, [checkSummon]);
  useEffect(() => onTableDocUpdated(({ waveId, kind }) => { if (waveId === wave?.id && kind === 'map') checkSummon(true); }), [wave?.id, checkSummon]);
  const [showMediaRecorder, setShowMediaRecorder] = useState(null); // 'audio' | 'video' | null (v2.7.0)
  const [uploadingMedia, setUploadingMedia] = useState(false); // Media upload in progress
  const [mediaUploadStatus, setMediaUploadStatus] = useState(''); // Status message during upload
  const [showCameraCapture, setShowCameraCapture] = useState(false); // Camera capture for image upload (v2.7.0)
  const [showPlexBrowser, setShowPlexBrowser] = useState(false); // Plex media browser (v2.15.0)
  const [plexConnections, setPlexConnections] = useState([]); // User's Plex connections
  const [showActionMenu, setShowActionMenu] = useState(false); // Overflow menu for additional actions
  const [showPhotoOptions, setShowPhotoOptions] = useState(false); // Photo button dropdown (IMG/CAM)

  // E2EE Migration state
  const [encryptionStatus, setEncryptionStatus] = useState(null); // { state, progress, participantsWithE2EE, totalParticipants }
  const [isEncryptingBatch, setIsEncryptingBatch] = useState(false);

  // Auto-open call modal if URL has call parameter (for pop-out windows)
  useEffect(() => {
    const urlParams = new URLSearchParams(window.location.search);
    const callWaveId = urlParams.get('call');
    const isPopout = urlParams.get('popout') === 'true';

    if (callWaveId && isPopout && callWaveId === wave?.id && !showCallModal) {
      // Auto-join the call in pop-out window
      setShowCallModal(true);
      setTimeout(() => {
        if (voiceCall.connectionState === 'disconnected') {
          voiceCall.startCall();
        }
      }, 500);
    }
  }, [wave?.id, showCallModal, voiceCall]);

  // Note: Call status polling is handled by useVoiceCall hook when waveId is provided

  // Load Plex connections (v2.15.0)
  useEffect(() => {
    const loadPlexConnections = async () => {
      try {
        const data = await fetchAPI('/plex/connections');
        setPlexConnections(data.connections || []);
      } catch (err) {
        // Silently fail - user may not have Plex feature enabled
        console.debug('Plex connections not available:', err.message);
      }
    };
    loadPlexConnections();
  }, [fetchAPI]);
  const fileInputRef = useRef(null);
  const fileAttachInputRef = useRef(null);

  // Helper functions for participant contact status (everyone listed as a
  // participant is on this server; people elsewhere are `travellers`)
  const isContact = (userId) => inPeopleList(contacts, 'id', userId);
  const hasSentRequestTo = (userId) => sentContactRequests?.some(r => r.to_user_id === userId) || false;
  const hasReceivedRequestFrom = (userId) => contactRequests?.some(r => r.from_user_id === userId) || false;

  // Helper functions for blocked/muted status
  const isBlocked = (userId) => inPeopleList(blockedUsers, 'blockedUserId', userId);
  const isMuted = (userId) => inPeopleList(mutedUsers, 'mutedUserId', userId);

  // E2EE: Helper to decrypt pings
  const decryptMessages = useCallback(async (pings, waveId) => {
    if (!e2ee.isUnlocked) return pings;

    const errors = {};
    const decrypted = await Promise.all(
      pings.map(async (ping) => {
        if (!ping.encrypted || !ping.nonce) {
          return ping; // Not encrypted
        }
        try {
          const plaintext = await e2ee.decryptPing(
            ping.content,
            ping.nonce,
            waveId,
            ping.keyVersion,
            pingSeal(ping)
          );
          return { ...ping, content: plaintext, _decrypted: true };
        } catch (err) {
          console.error(`❌ Failed to decrypt ping ${ping.id}:`, err.message);
          errors[ping.id] = err.message;
          return { ...ping, content: '[Unable to decrypt]', _decryptError: true };
        }
      })
    );
    setDecryptionErrors(prev => ({ ...prev, ...errors }));
    return decrypted;
  }, [e2ee]);

  /**
   * E2EE: decrypt a wave response's flat list and tree in ONE pass (v2.117.2).
   *
   * The tree holds the same pings as the flat list, so it used to be
   * decrypted a second time, one node at a time. Now each ping is decrypted
   * once and the tree takes its text from the flat result. A tree node that
   * is somehow not in the flat list is still decrypted, never shown as
   * ciphertext.
   */
  const decryptWavePings = useCallback(async (flat, tree, waveId) => {
    const nodes = [];
    const collect = (list) => { for (const n of list || []) { nodes.push(n); collect(n.children); } };
    collect(tree);
    const flatIds = new Set(flat.map(p => p.id));
    const extra = nodes.filter(n => !flatIds.has(n.id)).map(({ children, ...n }) => n);
    const decrypted = await decryptMessages([...flat, ...extra], waveId);
    const byId = new Map(decrypted.map(p => [p.id, p]));
    const overlay = (list) => list.map(n => {
      const d = byId.get(n.id);
      return {
        ...n,
        ...(d ? { content: d.content, _decrypted: d._decrypted, _decryptError: d._decryptError } : {}),
        children: Array.isArray(n.children) ? overlay(n.children) : n.children,
      };
    });
    return { flat: decrypted.slice(0, flat.length), tree: overlay(tree) };
  }, [decryptMessages]);

  // State for showing moderation menu
  const [showModMenu, setShowModMenu] = useState(null); // participant.id or null
  const [keyPanelFor, setKeyPanelFor] = useState(null); // participant.id whose key is open (v2.149.0)

  // Close any open dropdown when clicking outside
  useEffect(() => {
    if (!showWaveMenu && !showModMenu) return;
    const handleOutsideClick = () => {
      setShowWaveMenu(false);
      setShowModMenu(null);
    };
    document.addEventListener('click', handleOutsideClick);
    return () => document.removeEventListener('click', handleOutsideClick);
  }, [showWaveMenu, showModMenu]);

  const handleToggleBlock = async (participant) => {
    const wasBlocked = isBlocked(participant.id);
    const success = wasBlocked
      ? await onUnblockUser(participant.id)
      : await onBlockUser(participant.id);
    if (success) {
      showToast(wasBlocked ? `Unblocked ${participant.name}` : `Blocked ${participant.name}`, 'success');
      onBlockedMutedChange?.();
      // Reload wave to show/hide blocked user's pings
      loadWave(true);
    } else {
      showToast(formatError(`Failed to ${wasBlocked ? 'unblock' : 'block'} user`), 'error');
    }
    setShowModMenu(null);
  };

  const handleToggleMute = async (participant) => {
    const wasMuted = isMuted(participant.id);
    const success = wasMuted
      ? await onUnmuteUser(participant.id)
      : await onMuteUser(participant.id);
    if (success) {
      showToast(wasMuted ? `Unmuted ${participant.name}` : `Muted ${participant.name}`, 'success');
      onBlockedMutedChange?.();
      // Reload wave to show/hide muted user's pings
      loadWave(true);
    } else {
      showToast(formatError(`Failed to ${wasMuted ? 'unmute' : 'mute'} user`), 'error');
    }
    setShowModMenu(null);
  };

  const handleQuickSendRequest = async (participant) => {
    try {
      await fetchAPI('/contacts/request', {
        method: 'POST',
        body: { toUserId: participant.id }
      });
      showToast(`Contact request sent to ${participant.name}`, 'success');
      onRequestsChange?.();
    } catch (err) {
      showToast(err.message || formatError('Failed to send request'), 'error');
    }
  };

  const handleAcceptRequest = async (participant) => {
    const request = contactRequests?.find(r => r.from_user_id === participant.id);
    if (!request) return;
    try {
      await fetchAPI(`/contacts/requests/${request.id}/accept`, { method: 'POST' });
      showToast(`${participant.name} is now a contact!`, 'success');
      onRequestsChange?.();
      onContactsChange?.();
    } catch (err) {
      showToast(err.message || formatError('Failed to accept request'), 'error');
    }
  };

  // Thread collapse/expand functions with localStorage persistence
  const toggleThreadCollapse = (messageId) => {
    setCollapsed(prev => {
      const next = { ...prev, [messageId]: !prev[messageId] };
      // Persist to localStorage
      try {
        localStorage.setItem(`farhold_collapsed_${wave.id}`, JSON.stringify(next));
      } catch (e) {
        console.error('Failed to save collapse state:', e);
      }
      return next;
    });
  };

  const collapseAllThreads = () => {
    // Get all pings with children and collapse them
    const newCollapsed = {};
    const countThreads = (msgs) => {
      msgs.forEach(msg => {
        if (msg.children && msg.children.length > 0) {
          newCollapsed[msg.id] = true;
          countThreads(msg.children);
        }
      });
    };
    countThreads(waveData?.messages || []);
    setCollapsed(newCollapsed);
    try {
      localStorage.setItem(`farhold_collapsed_${wave.id}`, JSON.stringify(newCollapsed));
    } catch (e) {
      console.error('Failed to save collapse state:', e);
    }
    showToast(`All ${T.threads} collapsed`, 'success');
  };

  const expandAllThreads = () => {
    setCollapsed({});
    try {
      localStorage.setItem(`farhold_collapsed_${wave.id}`, JSON.stringify({}));
    } catch (e) {
      console.error('Failed to save collapse state:', e);
    }
    showToast(`All ${T.threads} expanded`, 'success');
  };

  // Content collapse functions (v2.23.0)
  const toggleContentCollapse = (messageId) => {
    setContentCollapsed(prev => {
      const next = { ...prev, [messageId]: !prev[messageId] };
      try {
        localStorage.setItem(`farhold_content_collapsed_${wave.id}`, JSON.stringify(next));
      } catch (e) {
        console.error('Failed to save content collapse state:', e);
      }
      return next;
    });
  };

  // Helper to check if a message is collapsible (long text, audio, video, or images)
  const isMessageCollapsible = (msg) => {
    if (msg.deleted) return false;
    if (msg.media_type === 'audio' || msg.media_type === 'video') return true;
    if (!msg.content) return false;
    if (msg.content.length > 150) return true;
    if (msg.content.includes('<img')) return true;
    return false;
  };

  const collapseAllContent = () => {
    const newContentCollapsed = {};
    const checkMessage = (msg) => {
      if (isMessageCollapsible(msg)) {
        newContentCollapsed[msg.id] = true;
      }
      msg.children?.forEach(checkMessage);
    };
    (waveData?.messages || []).forEach(checkMessage);
    setContentCollapsed(newContentCollapsed);
    try {
      localStorage.setItem(`farhold_content_collapsed_${wave.id}`, JSON.stringify(newContentCollapsed));
    } catch (e) {
      console.error('Failed to save content collapse state:', e);
    }
    showToast('All messages collapsed', 'success');
  };

  const expandAllContent = () => {
    setContentCollapsed({});
    try {
      localStorage.setItem(`farhold_content_collapsed_${wave.id}`, JSON.stringify({}));
    } catch (e) {
      console.error('Failed to save content collapse state:', e);
    }
    showToast('All messages expanded', 'success');
  };

  // Share ping to external platforms
  // Pin/unpin for the whole wave (v2.74.0). Pins are shared, so this is not a
  // personal bookmark — the toast says so, because the two are easy to confuse.
  const handleTogglePin = async (ping) => {
    const wasPinned = !!ping.pinned_at;
    try {
      await fetchAPI(`/pings/${encodeURIComponent(ping.id)}/pin`, { method: wasPinned ? 'DELETE' : 'POST' });
      setPinsReload(n => n + 1);
      // Refresh the timeline so the ping's own 📌 marker updates. The websocket
      // event does this for everyone else; the actor should not have to wait.
      loadWave(true);
      showToast(wasPinned ? 'Unpinned' : `Pinned for everyone in this ${T.wave}`, 'success');
    } catch (err) {
      showToast(err.message || 'Could not update pin', 'error');
    }
  };

  // Jump to a ping from the pins banner. A pin can easily be older than the
  // loaded window, so fall back to reloading the wave centred on it.
  const scrollToPing = async (pingId) => {
    const flash = () => {
      const el = messagesRef.current?.querySelector(`[data-message-id="${pingId}"]`);
      if (!el) return false;
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      el.style.transition = 'background 0.1s';
      el.style.background = 'var(--accent-amber)18';
      setTimeout(() => { el.style.background = ''; }, 1200);
      return true;
    };
    if (flash()) return;
    await loadWave(false, { around: pingId });
    // Give React a few frames to paint the new window before looking again.
    for (let i = 0; i < 8; i++) {
      await new Promise(r => setTimeout(r, 150));
      if (flash()) return;
    }
    showToast(`Could not find that ${T.ping}`, 'error');
  };

  const handleSharePing = async (ping) => {
    const shareUrl = `${BASE_URL}/share/${ping.id}`;
    const shareTitle = wave?.title || waveData?.title || 'Cortex';
    const shareText = `Check out this conversation on Cortex`;

    // Try native Web Share API first (mobile-friendly)
    if (navigator.share) {
      try {
        await navigator.share({
          title: shareTitle,
          text: shareText,
          url: shareUrl,
        });
        showToast(SUCCESS.shared, 'success');
        return;
      } catch (err) {
        // User cancelled or share failed - fall through to clipboard
        if (err.name !== 'AbortError') {
          console.error('Share failed:', err);
        }
      }
    }

    // Fallback: Copy to clipboard
    try {
      await navigator.clipboard.writeText(shareUrl);
      showToast(SUCCESS.copied, 'success');
    } catch (err) {
      // Final fallback for older browsers
      const textArea = document.createElement('textarea');
      textArea.value = shareUrl;
      textArea.style.position = 'fixed';
      textArea.style.left = '-9999px';
      document.body.appendChild(textArea);
      textArea.select();
      document.execCommand('copy');
      document.body.removeChild(textArea);
      showToast(SUCCESS.copied, 'success');
    }
  };

  const composeRef = useRef(null);
  const messagesRef = useRef(null);

  // v2.82.0 — announcement waves. waveData is the authoritative copy once the
  // wave has loaded; the list object stands in until then so the composer does
  // not flash into view and vanish. The server enforces all of this regardless
  // — hiding the controls is a courtesy, not the control.
  // v2.90.1 — deleting an event from the wave it belongs to. Mirrors the
  // calendar's handler, including the confirm: an event is shared state, and
  // removing one takes everyone else's answers with it.
  const handleDeleteEvent = async (ev) => {
    if (!window.confirm(`Delete "${ev.title}"?`)) return;
    try {
      await fetchAPI(`/events/${ev.id}`, { method: 'DELETE' });
      showToast('Event deleted', 'success');
      setSelectedEvent(null);
      setEventsReload(n => n + 1);
      loadWave(true);
    } catch (err) {
      showToast(err.message || formatError('Failed to delete event'), 'error');
    }
  };

  const annWave = waveData || wave || {};
  // v2.88.0 — staff of THIS wave may post too: appointed here, or inherited from
  // the crew that owns it. Only asked for when the wave is actually restricted,
  // since for an ordinary wave the answer cannot change the outcome.
  const isAnnouncementWave = (annWave.postPolicy || 'all') === 'staff';
  const [myWaveRole, setMyWaveRole] = useState(null);
  useEffect(() => {
    if (!isAnnouncementWave || !annWave.id) { setMyWaveRole(null); return; }
    let cancelled = false;
    fetchAPI(`/api/waves/${annWave.id}/roles`)
      .then(res => { if (!cancelled) setMyWaveRole(res?.yourRole || null); })
      .catch(() => { if (!cancelled) setMyWaveRole(null); });
    return () => { cancelled = true; };
  }, [isAnnouncementWave, annWave.id, fetchAPI]);

  // Whether this wave is the reader's own to run. A copy of another server's
  // wave is nobody's here: its createdBy is only whoever accepted first
  // (v2.185.9), and the server refuses them everything an owner may do.
  const isCopy = annWave.federationState === 'participant';
  const isOwner = !!currentUser?.id && annWave.createdBy === currentUser.id && !isCopy;

  const canPostHere = !isAnnouncementWave
    || isOwner
    || !!myWaveRole
    || canAccess(currentUser, 'moderator');
  const repliesAllowed = annWave.allowReplies !== false;
  // v2.140.0 — wave staff, or a Community member holding content.moderate here.
  const canRemovePings = !!waveData?.can_remove_pings;
  const openThreadHere = useCallback((msg) => onOpenThread?.(msg, { canRemovePings }), [onOpenThread, canRemovePings]);
  const reactionsAllowed = annWave.allowReactions !== false;

  // ===== Wave gestures (v2.77.0, revised v2.78.0) =====
  // Pull UP at the BOTTOM to reload. A wave is newest-last and you are already
  // sitting at the bottom, so the usual pull-down-at-the-top would have meant
  // scrolling back through a thousand messages to reach the gesture.
  const { pullDistance, refreshing } = usePullToRefresh(
    messagesRef,
    () => loadWave(true),
    { enabled: isMobile, edge: 'bottom' }
  );
  // The system's own back — gesture or button — closes the wave instead of the
  // app. Replaces the v2.77.0 left-edge swipe, which collided with Android's
  // back gesture and quit the PWA outright.
  useSystemBack(isMobile, onBack);
  const textareaRef = useRef(null);
  const composerRef = useRef(null);
  const hasMarkedAsReadRef = useRef(false);
  const hasCheckedInitialPositionRef = useRef(false); // Only check scroll position once per wave
  const scrollPositionToRestore = useRef(null);
  const lastTypingSentRef = useRef(null);
  const hasScrolledToUnreadRef = useRef(false);
  const scrollToAroundAttemptedRef = useRef(null); // Track around-reload to prevent infinite loops
  const userActionInProgressRef = useRef(false); // Suppress WebSocket reloads during user actions

  // Auto-focus composer when wave opens (desktop only — avoids mobile keyboard popup)
  useEffect(() => {
    if (!isMobile) {
      setTimeout(() => {
        composerRef.current?.focus();
      }, 100);
    }
  }, []);

  useEffect(() => {
    loadWave();
    hasMarkedAsReadRef.current = false; // Reset when switching waves
    hasCheckedInitialPositionRef.current = false; // Reset initial position check for new wave
    hasScrolledToUnreadRef.current = false; // Reset scroll-to-unread for new wave
    scrollToAroundAttemptedRef.current = null; // Reset around-reload guard for new wave

    // Notify server that user is viewing this wave (for notification suppression)
    if (sendWSMessage) {
      sendWSMessage({ type: 'viewing_wave', waveId: wave.id });
    }

    // Clear viewing state when app is backgrounded/minimized so notifications
    // are not suppressed while the wave is open but the app is not visible
    const handleVisibility = () => {
      if (sendWSMessage) {
        sendWSMessage({
          type: 'viewing_wave',
          waveId: document.hidden ? null : wave.id,
        });
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);

    // Cleanup: notify server when leaving wave
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
      if (sendWSMessage) {
        sendWSMessage({ type: 'viewing_wave', waveId: null });
      }
    };
  }, [wave.id, sendWSMessage]);

  // Reload wave when reloadTrigger changes (from WebSocket events)
  useEffect(() => {
    if (reloadTrigger > 0) {
      // Skip WebSocket-triggered reloads when a user action (send/edit/delete) is in progress
      // The user action will handle its own reload and scroll restoration
      if (userActionInProgressRef.current) {
        return;
      }
      // Only save scroll position if not already pending restoration
      // (prevents overwriting correct position during race conditions)
      if (messagesRef.current && scrollPositionToRestore.current === null) {
        const container = messagesRef.current;
        const isAtBottom = container.scrollHeight - container.scrollTop <= container.clientHeight + 100;
        // Use Infinity sentinel to mean "scroll to bottom" after reload
        scrollPositionToRestore.current = isAtBottom ? Infinity : container.scrollTop;
      }
      loadWave(true);
    }
  }, [reloadTrigger]);

  // Restore scroll position after wave data updates (for click-to-read and similar actions)
  // Use useLayoutEffect to restore scroll synchronously before browser paint
  useLayoutEffect(() => {
    if (scrollPositionToRestore.current !== null && messagesRef.current) {
      // Set flag to suppress scroll handler during restoration
      userActionInProgressRef.current = true;
      const target = scrollPositionToRestore.current === Infinity
        ? messagesRef.current.scrollHeight
        : scrollPositionToRestore.current;
      messagesRef.current.scrollTop = target;
      scrollPositionToRestore.current = null;
      // Clear flag after scroll events have settled
      setTimeout(() => {
        userActionInProgressRef.current = false;
      }, 100);
    }
  }, [waveData]);

  // Scroll to first unread message or bottom on initial wave load
  useEffect(() => {
    // Skip if: no data, no container, already scrolled, still loading, pending scroll restoration, OR navigating to specific ping
    if (!waveData || !messagesRef.current || hasScrolledToUnreadRef.current || loading || scrollPositionToRestore.current !== null || scrollToMessageId) return;

    // Only run once per wave
    hasScrolledToUnreadRef.current = true;

    const allPings = waveData.all_messages || [];

    // Find first unread ping (not authored by current user)
    const firstUnreadPing = allPings.find(m =>
      m.is_unread && !isOwnPing(m, currentUser?.id)
    );

    // Use requestAnimationFrame to ensure DOM is painted before scrolling
    requestAnimationFrame(() => {
      const container = messagesRef.current;
      if (!container) return;

      const scrollToTarget = () => {
        if (firstUnreadPing) {
          const pingElement = container.querySelector(`[data-message-id="${firstUnreadPing.id}"]`);
          if (pingElement) {
            // Use instant scroll first to ensure we reach the target
            pingElement.scrollIntoView({ behavior: 'instant', block: 'start' });
            // Then verify position after images/content may have loaded
            setTimeout(() => {
              if (messagesRef.current) {
                pingElement.scrollIntoView({ behavior: 'instant', block: 'start' });
              }
            }, 300);
            return;
          }
        }
        // No unread pings or element not found - scroll to bottom
        container.scrollTop = container.scrollHeight;
      };

      // Small delay to let React finish rendering message components
      setTimeout(scrollToTarget, 50);
    });
  }, [waveData, loading, currentUser?.id]);

  // Scroll to specific ping when navigating from notification
  useEffect(() => {
    if (!scrollToMessageId || !waveData || loading) {
      if (scrollToMessageId) {
        console.log(`🎯 Scroll to ping deferred - waveData: ${!!waveData}, loading: ${loading}`);
      }
      return;
    }

    console.log(`🎯 Attempting to scroll to ping ${scrollToMessageId}`);

    // Check if the ping exists in our data
    const pingInData = waveData.all_messages?.some(m => m.id === scrollToMessageId);
    if (!pingInData) {
      // Only attempt the around-reload once per target to prevent infinite loops
      if (scrollToAroundAttemptedRef.current !== scrollToMessageId) {
        scrollToAroundAttemptedRef.current = scrollToMessageId;
        console.log(`⚠️ Target ping ${scrollToMessageId} not in loaded data, reloading with around parameter...`);
        loadWave(false, { around: scrollToMessageId });
        return; // The effect will re-run when waveData updates with the target ping loaded
      }
      // Already tried and ping still not found — it may have been deleted
      console.log(`❌ Target ping ${scrollToMessageId} not found even after around-reload, giving up`);
      onScrollToMessageComplete?.();
      return;
    }

    // Wait for render to complete, with multiple retries
    let retryCount = 0;
    const maxRetries = 5;
    const retryDelay = 150;

    const scrollToTarget = () => {
      const element = document.querySelector(`[data-message-id="${scrollToMessageId}"]`);
      if (element) {
        console.log(`✅ Found ping ${scrollToMessageId} in DOM, scrolling...`);
        // Use instant scroll first to ensure we reach the target immediately
        element.scrollIntoView({ behavior: 'instant', block: 'center' });

        // Brief highlight effect
        element.style.transition = 'background-color 0.3s, outline 0.3s';
        element.style.backgroundColor = 'var(--accent-amber)20';
        element.style.outline = '2px solid var(--accent-amber)';

        // Verify scroll position after content (images, embeds) may have loaded
        // This corrects for lazy-loaded content changing the layout
        setTimeout(() => {
          element.scrollIntoView({ behavior: 'instant', block: 'center' });
        }, 200);

        // Second verification for slower-loading content
        setTimeout(() => {
          element.scrollIntoView({ behavior: 'instant', block: 'center' });
        }, 500);

        setTimeout(() => {
          element.style.backgroundColor = '';
          element.style.outline = '';
        }, 1500);

        // Clear the target
        onScrollToMessageComplete?.();
      } else if (retryCount < maxRetries) {
        // Ping not in DOM - might be rendering, retry
        retryCount++;
        console.log(`⏳ Ping ${scrollToMessageId} not in DOM yet, retry ${retryCount}/${maxRetries}...`);
        setTimeout(scrollToTarget, retryDelay);
      } else {
        // Give up after max retries
        console.log(`❌ Could not find ping ${scrollToMessageId} in DOM after ${maxRetries} retries`);
        onScrollToMessageComplete?.();
      }
    };

    // Use requestAnimationFrame for better timing with React render cycle
    requestAnimationFrame(() => {
      setTimeout(scrollToTarget, 50);
    });
  }, [scrollToMessageId, waveData, loading, onScrollToMessageComplete]);

  // Auto-collapse messages when preference enabled (v2.23.0)
  const hasAutoCollapsedRef = useRef(false);
  useEffect(() => {
    // Only run once per wave load when auto-collapse is enabled
    if (!waveData || !currentUser?.preferences?.autoCollapseMessages || hasAutoCollapsedRef.current) return;
    hasAutoCollapsedRef.current = true;

    const autoCollapsed = {};
    const checkMessage = (msg) => {
      if (isMessageCollapsible(msg)) {
        autoCollapsed[msg.id] = true;
      }
      msg.children?.forEach(checkMessage);
    };
    (waveData.messages || []).forEach(checkMessage);

    if (Object.keys(autoCollapsed).length > 0) {
      // Merge with any existing saved state (user's manual changes take precedence)
      setContentCollapsed(prev => ({ ...autoCollapsed, ...prev }));
    }
  }, [waveData, currentUser?.preferences?.autoCollapseMessages]);

  // Reset auto-collapse flag when switching waves
  useEffect(() => {
    hasAutoCollapsedRef.current = false;
  }, [wave.id]);

  // Mark wave as read when user scrolls to bottom or views unread messages
  useEffect(() => {
    if (!waveData || !messagesRef.current || hasMarkedAsReadRef.current) return;

    const markAsRead = () => {
      if (hasMarkedAsReadRef.current) return; // Prevent duplicate calls
      hasMarkedAsReadRef.current = true;

      console.log(`📖 Marking wave ${wave.id} as read...`);
      fetchAPI(`/waves/${wave.id}/read`, { method: 'POST' })
        .then(() => {
          console.log(`✅ Wave ${wave.id} marked as read, refreshing wave list`);
          onWaveUpdate?.();
        })
        .catch((err) => {
          console.error(`❌ Failed to mark wave ${wave.id} as read:`, err);
          hasMarkedAsReadRef.current = false; // Allow retry on error
        });
    };

    // Check if user has scrolled to bottom
    const handleScroll = () => {
      const container = messagesRef.current;
      // Skip if: no container, already marked, or user action in progress (e.g., clicking a ping)
      if (!container || hasMarkedAsReadRef.current || userActionInProgressRef.current) return;

      const isAtBottom = container.scrollHeight - container.scrollTop <= container.clientHeight + 100;
      if (isAtBottom) {
        markAsRead();
      }
    };

    const container = messagesRef.current;
    container.addEventListener('scroll', handleScroll);

    // Also mark as read if already at bottom on load (only check once per wave, not on refreshes)
    const checkInitialPosition = () => {
      if (hasMarkedAsReadRef.current || hasCheckedInitialPositionRef.current) return;
      hasCheckedInitialPositionRef.current = true; // Only check once per wave
      const isAtBottom = container.scrollHeight - container.scrollTop <= container.clientHeight + 100;
      if (isAtBottom) {
        markAsRead();
      }
    };
    // Only run initial position check if we haven't already
    if (!hasCheckedInitialPositionRef.current) {
      setTimeout(checkInitialPosition, 500);
    }

    return () => container.removeEventListener('scroll', handleScroll);
  }, [waveData, wave.id, fetchAPI, onWaveUpdate]);


  // Scroll to compose area when replying on mobile
  useEffect(() => {
    if (replyingTo && isMobile && composeRef.current) {
      setTimeout(() => {
        composeRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
      }, 100);
    }
  }, [replyingTo, isMobile]);

  // Auto-focus composer when replying
  useEffect(() => {
    if (replyingTo) {
      setTimeout(() => {
        composerRef.current?.focus();
      }, 50);
    }
  }, [replyingTo]);

  // Auto-resize textarea
  useEffect(() => {
    const textarea = textareaRef.current;
    if (textarea) {
      textarea.style.height = 'auto';
      textarea.style.height = Math.min(textarea.scrollHeight, 200) + 'px';
    }
  }, [newMessage]);

  const loadWave = async (isRefresh = false, { around } = {}) => {
    // Only show loading spinner on initial load, not on refresh
    // This prevents scroll position from being lost when the container is unmounted
    if (!isRefresh) {
      setLoading(true);
    }
    try {
      const query = around ? `?around=${encodeURIComponent(around)}` : '';
      const data = await fetchAPI(`/waves/${wave.id}${query}`);
      console.log('Wave API response:', data);

      // Ensure required fields exist with defaults
      if (!data.messages) data.messages = [];
      if (!data.all_messages) data.all_messages = [];
      if (!data.participants) data.participants = [];

      // E2EE: Decrypt messages if wave is encrypted and E2EE is unlocked
      if (data.encrypted && e2ee.isUnlocked) {
        try {
          // Decrypt each ping once; the tree reuses the flat list's result
          const { flat, tree } = await decryptWavePings(data.all_messages, data.messages, wave.id);
          data.all_messages = flat;
          data.messages = tree;
        } catch (decryptErr) {
          console.error('Failed to decrypt wave messages:', decryptErr);
        }
      }

      console.log('Wave data loaded:', {
        title: data.title,
        privacy: data.privacy,
        can_edit: data.can_edit,
        createdBy: data.createdBy,
        currentUserId: currentUser?.id,
        totalMessages: data.total_messages,
        hasMoreMessages: data.hasMoreMessages,
        messageCount: data.messages?.length,
        allMessagesCount: data.all_messages?.length,
        encrypted: data.encrypted
      });
      setWaveData(data);
      setHasMoreMessages(data.hasMoreMessages || false);
    } catch (err) {
      console.error('Failed to load wave:', err);
      if (err.code === 'GHOST_LOCKED') {
        // Hidden, and this login's PIN has lapsed or was never entered
        // (v2.185.10): nothing of it stays on screen while MainApp asks.
        setWaveData(null);
        window.dispatchEvent(new CustomEvent('cortex:ghost-locked', { detail: { done: (opened) => (opened ? loadWave() : onBack?.()) } }));
      } else showToast(formatError(`Failed to load ${T.wave}`), 'error');
    }
    if (!isRefresh) {
      setLoading(false);
    }
  };

  // E2EE: progress of a wave still encrypting its older pings (state 2).
  // `encrypted` is a boolean, so this checked `=== 1` / `=== 2` against it
  // and never ran: a wave left part-way stayed that way (v2.143.1).
  const loadEncryptionStatus = useCallback(async () => {
    if (!e2ee.isE2EEEnabled || !waveData) return;

    if (waveData.encryptionState !== 2) {
      setEncryptionStatus(null);
      return;
    }

    try {
      const status = await e2ee.getWaveEncryptionStatus(wave.id);
      setEncryptionStatus(status);
    } catch (err) {
      console.error('Failed to load encryption status:', err);
    }
  }, [e2ee, wave.id, waveData]);

  // Load encryption status when wave data changes
  useEffect(() => {
    if (waveData && e2ee.isE2EEEnabled) {
      loadEncryptionStatus();
    }
  }, [waveData?.id, waveData?.encryptionState, e2ee.isE2EEEnabled, loadEncryptionStatus]);

  // v2.143.0 — people here whose encryption key changed since this person's
  // devices last saw it, and renewing the key when someone who held it left.
  const keyChangedPeople = (waveData?.participants || [])
    .filter(p => p.id !== currentUser?.id && (e2ee.keyChanges || []).some(c => c.personId === p.id))
    .map(p => {
      const c = (e2ee.keyChanges || []).find(k => k.personId === p.id);
      return { ...p, verificationLost: !!c?.verificationLost, unsigned: !!c?.unsigned };
    });
  // v2.149.0 — opening the people list looks up each member's key, so a mark
  // there (verified, changed) is about the key the server hands out now, not
  // the one last seen. A swapped key shows here even if nobody was given a
  // wave key since.
  const membersKeyIds = showParticipants && waveData?.encrypted && e2ee.isUnlocked
    ? (waveData?.participants || []).filter(p => p.id !== currentUser?.id && !p.isRemote).slice(0, 100).map(p => p.id).join(',')
    : '';
  useEffect(() => {
    if (!membersKeyIds) return;
    for (const id of membersKeyIds.split(',')) e2ee.lookUpKey(id).catch(() => {});
  }, [membersKeyIds]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (waveData?.encrypted && waveData?.rekeyNeeded && waveData?.canRotateKey && e2ee.isUnlocked) {
      e2ee.runPendingRotations();
    }
  }, [waveData?.id, waveData?.rekeyNeeded, waveData?.canRotateKey, e2ee.isUnlocked]); // eslint-disable-line react-hooks/exhaustive-deps

  // E2EE: Continue encrypting pings in batches
  const handleContinueEncryption = async () => {
    if (!e2ee.isUnlocked || isEncryptingBatch) return;

    setIsEncryptingBatch(true);
    try {
      let hasMore = true;
      let totalEncrypted = 0;

      // Process batches until done or error
      while (hasMore) {
        const result = await e2ee.encryptLegacyWaveBatch(wave.id, 50);
        totalEncrypted += result.encrypted;
        // A batch that changed nothing would repeat forever.
        hasMore = result.hasMore && result.encrypted > 0;

        // Update progress
        setEncryptionStatus(prev => ({
          ...prev,
          progress: result.progress,
          remaining: result.remaining,
          encryptionState: result.encryptionState
        }));

        // Small delay between batches to avoid overwhelming
        if (hasMore) {
          await new Promise(resolve => setTimeout(resolve, 100));
        }
      }

      if (totalEncrypted > 0) {
        showToast(`Encrypted ${totalEncrypted} messages`, 'success');
      }

      // Refresh wave data to show encrypted content
      await loadWave(true);
      await loadEncryptionStatus();
    } catch (err) {
      console.error('Failed to encrypt batch:', err);
      showToast(err.message || formatError('Failed to encrypt messages'), 'error');
    } finally {
      setIsEncryptingBatch(false);
    }
  };

  // Load older messages (pagination)
  const loadMoreMessages = async () => {
    if (loadingMore || !waveData?.all_messages?.length) return;

    setLoadingMore(true);
    try {
      // Get the oldest message ID from current set
      const oldestMessage = waveData.all_messages[0]; // First message is oldest (sorted by created_at)
      const data = await fetchAPI(`/waves/${wave.id}/messages?limit=50&before=${encodeURIComponent(oldestMessage.id)}`);

      if (data.messages.length > 0) {
        // Save scroll position before adding messages
        const container = messagesRef.current;
        const scrollHeightBefore = container?.scrollHeight || 0;

        // E2EE: Decrypt new messages if wave is encrypted
        let decryptedMessages = data.messages;
        if (waveData?.encrypted && e2ee.isUnlocked) {
          try {
            decryptedMessages = await decryptMessages(data.messages, wave.id);
          } catch (decryptErr) {
            console.error('Failed to decrypt older messages:', decryptErr);
          }
        }

        // Merge older messages with existing ones
        const mergedMessages = [...decryptedMessages, ...waveData.all_messages];

        // Rebuild the message tree - treat orphaned replies (parent not in set) as roots
        const messageIds = new Set(mergedMessages.map(m => m.id));
        function buildMessageTree(messages, parentId = null) {
          return messages
            .filter(m => {
              if (parentId === null) {
                // Root level: include messages with no parent OR whose parent isn't loaded
                return m.parent_id === null || !messageIds.has(m.parent_id);
              }
              return m.parent_id === parentId;
            })
            .map(m => ({ ...m, children: buildMessageTree(messages, m.id) }));
        }

        const tree = buildMessageTree(mergedMessages);

        setWaveData(prev => ({
          ...prev,
          messages: tree,
          all_messages: mergedMessages,
        }));
        setHasMoreMessages(data.hasMore);

        // Restore scroll position after DOM updates
        setTimeout(() => {
          if (container) {
            const scrollHeightAfter = container.scrollHeight;
            container.scrollTop = scrollHeightAfter - scrollHeightBefore;
          }
        }, 50);
      } else {
        setHasMoreMessages(false);
      }
    } catch (err) {
      showToast(formatError('Failed to load older messages'), 'error');
    }
    setLoadingMore(false);
  };

  const handleSendMessage = async (messageContent, { roll: chosenRoll = null } = {}) => {
    let content = messageContent || newMessage;
    if (!chosenRoll && !content.trim()) return;
    const isReply = replyingTo !== null;

    // Dice (v2.158.0): /roll and the dice tray. The server rolls; the ping
    // carries the label (sealed like any ping) and points at the roll.
    let rollToPost = chosenRoll;
    if (!rollToPost && ttrpgEnabled) {
      const command = parseRollCommand(content);
      if (command) {
        if (!table) { showToast(`This ${T.wave} isn't a table. Its owner can make it one: ⋮ → Make this a table`, 'error'); return; }
        if (command.error) { showToast(command.error, 'error'); return; }
        rollToPost = command;
      }
    }
    let rollId = null;
    let rolled = null;
    if (rollToPost) {
      try {
        const { roll } = await fetchAPI(`/waves/${encodeURIComponent(wave.id)}/rolls`, {
          method: 'POST',
          body: { expression: rollToPost.expression, ...(rollToPost.visibility ? { visibility: rollToPost.visibility } : {}), ...(rollToPost.ref ? { ref: rollToPost.ref } : {}) },
        });
        rememberRoll(roll);
        rollId = roll.id;
        rolled = roll;
        content = rollToPost.label || rollFallback(roll.expression);
      } catch (err) {
        showToast(err.message || 'Could not roll', 'error');
        return null;
      }
    }

    // Suppress WebSocket-triggered reloads during this operation
    userActionInProgressRef.current = true;

    try {
      // Save scroll position if replying (so we don't jump around)
      if (isReply && messagesRef.current) {
        scrollPositionToRestore.current = messagesRef.current.scrollTop;
      }

      // E2EE: Encrypt message if wave is encrypted and E2EE is unlocked
      let messageBody = { wave_id: wave.id, parent_id: replyingTo?.id || null, content };
      if (rollId) messageBody.rollId = rollId;
      // The server applies the wave's timer itself; only a shorter choice is sent.
      if (pingExpiry) messageBody.expiresIn = pingExpiry;
      // An encrypted ping's files are named here, from the plaintext, so they
      // can be erased with it.
      if (effectiveTtl(pingExpiry, waveData?.pingTtl) && waveData?.encrypted) {
        const paths = uploadPathsIn(content);
        if (paths.length) messageBody.attachments = paths;
      }

      // v2.143.0: through sealPing, which also refuses to send while
      // encryption is locked (this used to fall through and send plain text),
      // and labels the ping with the key version it was really sealed with.
      if (waveData?.encrypted) {
        try {
          messageBody = { ...messageBody, ...(await sealPing(e2ee, waveData, content)) };
        } catch (encryptErr) {
          console.error('Failed to encrypt message:', encryptErr);
          showToast(formatError(e2ee.isUnlocked && !['KEY_PENDING', 'KEY_UNPROVEN'].includes(encryptErr.code) ? 'Failed to encrypt message' : encryptErr.message), 'error');
          userActionInProgressRef.current = false;
          return;
        }
      }

      await fetchAPI('/pings', {
        method: 'POST',
        body: messageBody,
      });
      // The plaintext is the only place an attachment's home wave is visible
      // when the ping is encrypted — the server never sees it. Fire and forget:
      // a file that stays public is the old behaviour, not a failed send.
      registerAttachments(content, wave.id);
      setNewMessage('');
      setReplyingTo(null);
      if (!chosenRoll) showToast(SUCCESS.messageSent, 'success');
      await loadWave(true);

      // Only scroll to bottom if posting a root message (not a reply)
      if (!isReply) {
        setTimeout(() => {
          if (messagesRef.current) {
            messagesRef.current.scrollTop = messagesRef.current.scrollHeight;
          }
          // Clear the flag after scroll completes
          userActionInProgressRef.current = false;
        }, 150);
      } else {
        // For replies, clear the flag after scroll restoration has time to complete
        setTimeout(() => {
          userActionInProgressRef.current = false;
        }, 150);
      }
      return rolled;
    } catch (err) {
      showToast(formatError('Failed to send message'), 'error');
      scrollPositionToRestore.current = null; // Clear on error
      userActionInProgressRef.current = false;
      return null;
    }
  };

  // Handle image upload for messages
  // Receive finished uploads meant for this wave's message box — including
  // ones that finished while another wave was open (v2.111.0).
  // Which wave the on-screen composer belongs to: only once that wave has
  // loaded. On a switch there is a render where the new wave id is set but the
  // old wave's data and composer are still showing.
  const readyForRef = useRef(null);
  readyForRef.current = (!loading && waveData && (waveData.id || wave?.id) === wave?.id) ? wave?.id : null;
  useEffect(() => registerUploadTarget(wave?.id, 'wave', (text, item) => {
    // While the wave is loading there is no composer, or the previous wave's
    // is about to be replaced: refuse, and the upload is offered again.
    if (!composerRef.current || readyForRef.current !== wave?.id) return false;
    composerRef.current.appendMessage(text);
    composerRef.current.focus();
    const what = item.kind === 'picture' ? 'Picture' : 'File';
    showToast(item.deferred ? `${what} finished uploading — it's in the message box, ready to send` : (item.kind === 'picture' ? 'Image uploaded' : 'File attached'), 'success');
  }), [wave?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleImageUpload = async (file) => {
    if (!file) return;

    // Validate file type
    const allowedTypes = ['image/jpeg', 'image/jpg', 'image/png', 'image/gif', 'image/webp'];
    if (!allowedTypes.includes(file.type)) {
      showToast('Invalid file type. Allowed: jpg, png, gif, webp', 'error');
      return;
    }

    // Validate file size (10MB max)
    if (file.size > 10 * 1024 * 1024) {
      showToast('File too large. Maximum size is 10MB', 'error');
      return;
    }

    setUploading(true);
    try {
      const formData = new FormData();
      formData.append('image', file);
      // v2.104.0 — name the conversation so the server can bind the file to
      // it. An attachment nobody can attribute to a wave is an attachment
      // nobody can protect.
      if (wave?.id) formData.append('waveId', wave.id);


      const data = await uploadFile('/uploads', formData, { label: file.name || 'Picture', size: file.size });
      // Into THIS wave's message box — `wave` is the one the upload started
      // in, even if the person has since opened another (v2.111.0).
      deliverUpload({ waveId: wave.id, surface: 'wave', text: data.url, kind: 'picture', label: file.name, waveTitle: wave.title });
    } catch (err) {
      if (!err.cancelled) showToast(err.message || formatError('Failed to upload image'), 'error');
    } finally {
      setUploading(false);
      // Reset file input
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    }
  };

  // Handle general file upload for messages
  const handleFileUpload = async (file) => {
    if (!file) return;

    // If it's an image, delegate to existing image upload handler
    const imageTypes = ['image/jpeg', 'image/jpg', 'image/png', 'image/gif', 'image/webp'];
    if (imageTypes.includes(file.type)) {
      handleImageUpload(file);
      return;
    }

    // Validate file size (25MB max)
    if (file.size > 25 * 1024 * 1024) {
      showToast('File too large. Maximum size is 25MB', 'error');
      return;
    }

    setUploading(true);
    try {
      const formData = new FormData();
      formData.append('file', file);
      // v2.104.0 — name the conversation so the server can bind the file to
      // it. An attachment nobody can attribute to a wave is an attachment
      // nobody can protect.
      if (wave?.id) formData.append('waveId', wave.id);


      const data = await uploadFile('/uploads/file', formData, { label: file.name || 'File', size: file.size });
      // Insert file marker into the message
      const marker = `[file:${data.filename}:${data.size}]${data.url}`;
      deliverUpload({ waveId: wave.id, surface: 'wave', text: marker, kind: 'file', label: file.name, waveTitle: wave.title });
    } catch (err) {
      if (!err.cancelled) showToast(err.message || 'Failed to upload file', 'error');
    } finally {
      setUploading(false);
      if (fileAttachInputRef.current) {
        fileAttachInputRef.current.value = '';
      }
    }
  };

  // Handle media recording completion (v2.7.0)
  const handleMediaRecordingComplete = async (blob, duration) => {
    if (!blob) return;

    const mediaType = showMediaRecorder; // 'audio' or 'video'
    setUploadingMedia(true);
    setShowMediaRecorder(null); // Close recorder immediately

    try {
      // Show upload status - video files are transcoded server-side
      if (mediaType === 'video') {
        setMediaUploadStatus('Uploading and transcoding video...');
      } else {
        setMediaUploadStatus('Uploading audio...');
      }

      // Upload the media file - explicitly set MIME type based on recording type
      // Don't rely on blob.type as it may be empty or incorrect in some browsers
      const mimeType = mediaType === 'video' ? 'video/webm' : 'audio/webm';
      const file = new File([blob], `recording.webm`, { type: mimeType });
      console.log(`Uploading media: blob.type=${blob.type}, file.type=${file.type}, size=${file.size}`);

      const formData = new FormData();
      formData.append('media', file);
      // v2.104.0 — name the conversation so the server can bind the file to
      // it. An attachment nobody can attribute to a wave is an attachment
      // nobody can protect.
      if (wave?.id) formData.append('waveId', wave.id);

      formData.append('duration', Math.round(duration * 1000).toString()); // Convert to ms

      const uploadData = await uploadFile('/uploads/media', formData, { label: mediaType === 'video' ? 'Video recording' : 'Voice recording', size: file.size });
      setMediaUploadStatus('Sending message...');

      // Create ping with media
      let messageBody = {
        wave_id: wave.id,
        parent_id: replyingTo?.id || null,
        content: '', // Empty content for media pings
        mediaType: uploadData.type,
        mediaUrl: uploadData.url,
        mediaDuration: uploadData.duration,
        ...(pingExpiry ? { expiresIn: pingExpiry } : {}),
      };

      // Handle E2EE - for now, just mark media as not encrypted
      // TODO: Implement media encryption in Phase 5
      if (waveData?.encrypted) {
        try {
          // For encrypted waves, we'll encrypt the content (empty for media pings)
          // The media file itself is stored unencrypted for now
          messageBody = {
            ...messageBody,
            ...(await sealPing(e2ee, waveData, '')),
            mediaEncrypted: false, // Media not encrypted yet
          };
        } catch (encryptErr) {
          console.error('Failed to encrypt message:', encryptErr);
          showToast(formatError(e2ee.isUnlocked && !['KEY_PENDING', 'KEY_UNPROVEN'].includes(encryptErr.code) ? 'Failed to encrypt message' : encryptErr.message), 'error');
          setUploadingMedia(false);
          setMediaUploadStatus('');
          return;
        }
      }

      await fetchAPI('/pings', {
        method: 'POST',
        body: messageBody,
      });

      showToast(`${mediaType === 'video' ? 'Video' : 'Voice'} message sent`, 'success');
      setReplyingTo(null);
      await loadWave(true);

      // Scroll to bottom
      setTimeout(() => {
        if (messagesRef.current) {
          messagesRef.current.scrollTop = messagesRef.current.scrollHeight;
        }
      }, 150);
    } catch (err) {
      if (!err.cancelled) showToast(err.message || formatError('Failed to send media'), 'error');
    } finally {
      setUploadingMedia(false);
      setMediaUploadStatus('');
    }
  };

  const handleArchive = async () => {
    try {
      await fetchAPI(`/waves/${wave.id}/archive`, {
        method: 'POST',
        body: { archived: !waveData?.is_archived },
      });
      showToast(waveData?.is_archived ? SUCCESS.waveRestored : SUCCESS.waveArchived, 'success');
      onWaveUpdate?.();
      onBack();
    } catch (err) {
      showToast(formatError(`Failed to archive ${T.wave}`), 'error');
    }
  };

  const handleHide = async () => {
    try {
      const isHidden = waveData?.is_hidden;
      await fetchAPI(`/waves/${wave.id}/hide`, {
        method: 'POST',
        body: { hidden: !isHidden },
      });
      showToast(isHidden ? GHOST_PROTOCOL.waveRevealed : GHOST_PROTOCOL.waveHidden, 'success');
      onWaveUpdate?.();
      onBack();
    } catch (err) {
      showToast(err.message || `Failed to update ${T.wave} visibility`, 'error');
    }
  };

  const handleDeleteWave = () => {
    setShowDeleteConfirm(true);
  };

  const confirmDeleteWave = async () => {
    try {
      await fetchAPI(`/waves/${wave.id}`, { method: 'DELETE' });
      showToast(SUCCESS.waveDeleted, 'success');
      onBack();
      onWaveUpdate?.();
    } catch (err) {
      showToast(err.message || formatError(`Failed to delete ${T.wave}`), 'error');
    }
  };

  const handleDecryptWave = async () => {
    if (!waveData.encrypted) {
      showToast(`${T.Wave} is not encrypted`, 'error');
      return;
    }

    if (!e2ee.isUnlocked) {
      showToast(`Unlock E2EE first to decrypt this ${T.wave}`, 'error');
      return;
    }

    const confirmed = window.confirm(
      'This will permanently decrypt all messages in this wave. Encrypted content will be converted to plain text. This cannot be undone.\n\nContinue?'
    );
    if (!confirmed) return;

    setDecryptingWave(true);
    try {
      await removeWaveEncryption({ waveId: wave.id, fetchAPI, e2ee });

      showToast(`${T.Wave} decrypted successfully! All messages are now unencrypted.`, 'success');
      await loadWave(true);
      onWaveUpdate?.();
    } catch (err) {
      console.error('Wave decryption error:', err);
      showToast(err.message || formatError(`Failed to decrypt ${T.wave}`), 'error');
    } finally {
      setDecryptingWave(false);
    }
  };

  const handleDeleteMessage = (message) => {
    setMessageToDelete(message);
  };

  const handleStartEdit = (message) => {
    setEditingMessageId(message.id);
    // Strip HTML tags to get plain text for editing
    setEditContent(messageText(message.content));
  };

  const handleSaveEdit = async (messageId) => {
    if (!editContent.trim()) {
      showToast(`${T.Ping} cannot be empty`, 'error');
      return;
    }

    // Suppress WebSocket-triggered reloads and preserve scroll
    userActionInProgressRef.current = true;
    if (messagesRef.current) {
      scrollPositionToRestore.current = messagesRef.current.scrollTop;
    }

    try {
      let body = { content: editContent };

      if (waveData?.encrypted) {
        try {
          body = await sealPing(e2ee, waveData, editContent);
        } catch (encryptErr) {
          console.error('Failed to encrypt edited message:', encryptErr);
          showToast(e2ee.isUnlocked && !['KEY_PENDING', 'KEY_UNPROVEN'].includes(encryptErr.code) ? 'Failed to encrypt message' : encryptErr.message, 'error');
          userActionInProgressRef.current = false;
          return;
        }
      }

      await fetchAPI(`/pings/${encodeURIComponent(messageId)}`, {
        method: 'PUT',
        body,
      });
      showToast(SUCCESS.messageUpdated, 'success');
      setEditingMessageId(null);
      setEditContent('');
      await loadWave(true);
      // Clear flag after scroll restoration has time to complete
      setTimeout(() => {
        userActionInProgressRef.current = false;
      }, 150);
    } catch (err) {
      showToast(err.message || formatError('Failed to update message'), 'error');
      scrollPositionToRestore.current = null;
      userActionInProgressRef.current = false;
    }
  };

  const handleCancelEdit = () => {
    setEditingMessageId(null);
    setEditContent('');
  };

  const handleReaction = async (messageId, emoji) => {
    // Suppress WebSocket-triggered reloads and preserve scroll
    userActionInProgressRef.current = true;
    if (messagesRef.current) {
      scrollPositionToRestore.current = messagesRef.current.scrollTop;
    }

    try {
      await fetchAPI(`/pings/${encodeURIComponent(messageId)}/react`, {
        method: 'POST',
        body: { emoji },
      });
      // Reload wave data immediately to show the reaction
      await loadWave(true);
      // Clear flag after scroll restoration has time to complete
      setTimeout(() => {
        userActionInProgressRef.current = false;
      }, 150);
    } catch (err) {
      showToast(err.message || formatError('Failed to add reaction'), 'error');
      scrollPositionToRestore.current = null;
      userActionInProgressRef.current = false;
    }
  };

  const handleReportMessage = (message) => {
    // Extract preview text from message content (strip HTML tags)
    const textContent = message.content?.replace(/<[^>]*>/g, '').slice(0, 100) || '';
    setReportTarget({
      type: 'message',
      targetId: message.id,
      targetPreview: `${message.sender_name}: ${textContent}${message.content?.length > 100 ? '...' : ''}`,
    });
  };

  const confirmDeleteMessage = async () => {
    if (!messageToDelete) return;

    // Suppress WebSocket-triggered reloads and preserve scroll
    userActionInProgressRef.current = true;
    if (messagesRef.current) {
      scrollPositionToRestore.current = messagesRef.current.scrollTop;
    }

    try {
      await fetchAPI(`/pings/${encodeURIComponent(messageToDelete.id)}`, { method: 'DELETE' });
      showToast(SUCCESS.messageDeleted, 'success');
      await loadWave(true);
      // Clear flag after scroll restoration has time to complete
      setTimeout(() => {
        userActionInProgressRef.current = false;
      }, 150);
    } catch (err) {
      showToast(err.message || formatError('Failed to delete message'), 'error');
      scrollPositionToRestore.current = null;
      userActionInProgressRef.current = false;
    }
  };

  const handleMessageClick = async (messageId) => {
    // Suppress WebSocket-triggered reloads and preserve scroll
    userActionInProgressRef.current = true;
    if (messagesRef.current) {
      scrollPositionToRestore.current = messagesRef.current.scrollTop;
    }

    try {
      console.log(`📖 Marking ping ${messageId} as read...`);
      await fetchAPI(`/pings/${encodeURIComponent(messageId)}/read`, { method: 'POST' });
      // Reload wave to update unread status
      await loadWave(true);
      // Also refresh wave list to update unread counts
      console.log('📋 Calling onWaveUpdate to refresh wave list...', { onWaveUpdate: typeof onWaveUpdate });
      if (onWaveUpdate) {
        onWaveUpdate();
      } else {
        console.warn('⚠️ onWaveUpdate is not defined!');
      }
      // Clear flag after scroll restoration has time to complete
      setTimeout(() => {
        userActionInProgressRef.current = false;
      }, 150);
    } catch (err) {
      console.error(`❌ Failed to mark ping ${messageId} as read:`, err);
      showToast(formatError(`Failed to mark ${T.ping} as read`), 'error');
      scrollPositionToRestore.current = null;
      userActionInProgressRef.current = false;
    }
  };

  const handleTyping = () => {
    if (!newMessage.trim() || !sendWSMessage) return;
    const now = Date.now();
    // Throttle: Send typing event max once every 2 seconds
    if (!lastTypingSentRef.current || now - lastTypingSentRef.current > 2000) {
      sendWSMessage({
        type: 'user_typing',
        waveId: wave.id
      });
      lastTypingSentRef.current = now;
    }
  };

  // The wave as loaded knows its channel and review state; the tab may not.
  const config = waveAudience({ ...wave, ...(waveData || {}) });

  // Must be declared before any conditional returns (Rules of Hooks)
  // v2.185.15: filter blocked/muted authors (local and remote) immediately in
  // the main wave view too, matching FocusView and ThreadPanel. The server
  // filters them on load as well.
  const allPings = React.useMemo(() => {
    const list = waveData?.all_messages || [];
    if (!blockedUsers?.length && !mutedUsers?.length) return list;
    return list.filter(m =>
      !inPeopleList(blockedUsers, 'blockedUserId', m.author_id, authorNodeOf(m))
      && !inPeopleList(mutedUsers, 'mutedUserId', m.author_id, authorNodeOf(m))
    );
  }, [waveData?.all_messages, blockedUsers, mutedUsers]);
  const participants = waveData?.participants || [];

  const parentMap = React.useMemo(() => {
    const map = new Map();
    allPings.forEach(m => map.set(m.id, m));
    return map;
  }, [allPings]);

  // Count of direct children per ping (for thread reply count on threaded messages)
  const replyCountMap = React.useMemo(() => {
    const map = new Map();
    allPings.forEach(m => {
      if (m.parent_id) map.set(m.parent_id, (map.get(m.parent_id) || 0) + 1);
    });
    return map;
  }, [allPings]);

  const pings = React.useMemo(() => {
    return allPings.filter(m => {
      if (!m.parent_id) return true;
      const parent = parentMap.get(m.parent_id);
      return !parent?.threaded;
    });
  }, [allPings, parentMap]);

  // One collapse/expand control instead of two (v2.74.0). Its state comes from
  // the pings actually loaded, not from the keys of contentCollapsed — that map
  // keeps entries for pings scrolled out of the window, so counting it would
  // label the button wrong.
  const collapsibleIds = React.useMemo(
    () => allPings.filter(isMessageCollapsible).map(m => m.id),
    [allPings]
  );
  const anyCollapsed = collapsibleIds.some(id => contentCollapsed[id]);

  if (loading) return <LoadingSpinner />;
  if (!waveData) return <div style={{ padding: '20px', color: 'var(--text-dim)' }}>{T.Wave} not found</div>;

  // Safe access with fallbacks for pagination fields
  // Note: API returns `messages` and `all_messages` but we use `pings` internally (v1.11.0)
  const total = allPings.length;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, overflow: 'hidden' }}>
      {/* Header */}
      <div style={{
        // Tight on a phone (v2.168.0): every line here is a line less of the conversation.
        padding: isMobile ? '4px 8px' : '16px 20px', background: 'linear-gradient(90deg, var(--bg-surface), var(--bg-hover), var(--bg-surface))',
        borderBottom: '1px solid var(--border-subtle)', display: 'flex', alignItems: 'center', gap: isMobile ? '8px' : '16px', flexWrap: 'wrap',
        flexShrink: 0,
      }}>
        <button onClick={onBack} style={{
          padding: isMobile ? '4px 10px' : '6px 10px', background: 'transparent', border: '1px solid var(--border-primary)',
          color: 'var(--text-dim)', cursor: 'pointer', fontFamily: 'monospace', fontSize: '0.75rem',
        }}>←</button>
        <div style={{ flex: 1, minWidth: 0 }}>
          {/* Breadcrumb for burst waves (v2.1.0) */}
          {waveData.parent_wave && (
            <div style={{
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
              marginBottom: '4px',
              fontSize: '0.7rem',
              color: 'var(--text-dim)',
            }}>
              <button
                onClick={() => onNavigateToWave({ id: waveData.parent_wave.id, title: waveData.parent_wave.title })}
                style={{
                  background: 'transparent',
                  border: 'none',
                  color: 'var(--accent-teal)',
                  cursor: 'pointer',
                  fontFamily: 'monospace',
                  fontSize: '0.7rem',
                  padding: '0',
                  textDecoration: 'underline',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  maxWidth: '200px',
                }}
                title={`Return to ${waveData.parent_wave.title}`}
              >
                {waveData.parent_wave.title}
              </button>
              <span style={{ color: 'var(--text-dim)' }}>→</span>
            </div>
          )}
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <span style={{ color: 'var(--text-primary)', fontSize: isMobile ? '0.9rem' : '1.1rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{waveData.title}</span>
            {waveData.group_name && <span style={{ color: 'var(--text-muted)', fontSize: '0.75rem' }}>({waveData.group_name})</span>}
          </div>
          {editingTopic ? (
            <input
              autoFocus
              value={topicDraft}
              onChange={(e) => setTopicDraft(e.target.value)}
              onBlur={async () => {
                const trimmed = topicDraft.trim();
                if (trimmed !== (waveData.topic || '')) {
                  try {
                    await fetchAPI(`/waves/${wave.id}`, { method: 'PUT', body: { topic: trimmed } });
                    waveData.topic = trimmed || null;
                  } catch (e) { showToast('Failed to update topic', 'error'); }
                }
                setEditingTopic(false);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') e.target.blur();
                if (e.key === 'Escape') { setTopicDraft(waveData.topic || ''); setEditingTopic(false); }
              }}
              placeholder="Set a topic..."
              maxLength={300}
              style={{
                width: '100%', padding: '2px 4px', background: 'var(--bg-elevated)',
                border: '1px solid var(--border-primary)', color: 'var(--text-muted)',
                fontSize: '0.75rem', fontStyle: 'italic', fontFamily: 'inherit',
              }}
            />
          ) : waveData.topic ? (
            <div
              onClick={() => {
                if (isOwner) {
                  setTopicDraft(waveData.topic || '');
                  setEditingTopic(true);
                }
              }}
              style={{
                color: 'var(--text-muted)', fontSize: '0.75rem', fontStyle: 'italic',
                cursor: isOwner ? 'pointer' : 'default',
              }}
              title={isOwner ? 'Click to edit topic' : ''}
            >
              {waveData.topic}
            </div>
          ) : isOwner && !isMobile ? (
            // On a phone an empty "+ Set topic" cost the title a second line (v2.168.1); it's in the ⋮ menu there.
            <div
              onClick={() => { setTopicDraft(''); setEditingTopic(true); }}
              style={{ color: 'var(--text-muted)', fontSize: '0.7rem', cursor: 'pointer', opacity: 0.5 }}
            >
              + Set topic
            </div>
          ) : null}
        </div>
        {/* Wave header actions: three-dot menu + privacy badge */}
        <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
          {/* The table panel (v2.169.0): only in a wave that is a table. */}
          {ttrpgEnabled && table && (
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); openTablePanel(); }}
              title={table.isGm ? 'GM screen: sheets, encounter, map' : 'Table: your character, the encounter, the map'}
              aria-label={table.isGm ? 'Open the GM screen' : 'Open the table'}
              style={{
                background: 'transparent', border: 'none', cursor: 'pointer', lineHeight: 1,
                fontSize: isMobile ? '1.15rem' : '1.05rem',
                padding: isMobile ? '8px 6px' : '4px 6px',
                minHeight: isMobile ? '44px' : 'auto',
              }}
            >
              🎲
            </button>
          )}
          {/* Three-dot menu */}
          <div style={{ position: 'relative' }}>
            <button
              onClick={(e) => { e.stopPropagation(); setShowWaveMenu(!showWaveMenu); }}
              title={`${T.Wave} actions`}
              style={{
                background: 'transparent',
                border: 'none',
                color: 'var(--text-dim)',
                cursor: 'pointer',
                fontSize: '1.2rem',
                padding: isMobile ? '8px 10px' : '4px 8px',
                lineHeight: 1,
                minHeight: isMobile ? '44px' : 'auto',
              }}
            >
              ⋮
            </button>
            {/* Wave actions dropdown */}
            {showWaveMenu && (
              <div
                style={{
                  position: 'absolute',
                  right: 0,
                  top: '100%',
                  marginTop: '4px',
                  background: 'var(--bg-elevated)',
                  border: '1px solid var(--border-primary)',
                  borderRadius: '4px',
                  boxShadow: '0 4px 12px rgba(0, 0, 0, 0.3)',
                  minWidth: '180px',
                  zIndex: 1000,
                }}
                onClick={(e) => e.stopPropagation()}
              >
                <div style={{ padding: '4px 0' }}>
                  {/* Voice/Video Call */}
                  <div
                    onClick={() => {
                      setShowWaveMenu(false);
                      openCallModal();
                    }}
                    title={callsHeldBack ? 'Unavailable on a slow connection' : undefined}
                    style={{
                      padding: '10px 14px',
                      cursor: 'pointer',
                      fontSize: '0.85rem',
                      color: callsHeldBack ? 'var(--text-muted)' : 'var(--accent-green)',
                      background: 'transparent',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '8px',
                    }}
                    onMouseEnter={(e) => e.currentTarget.style.background = 'var(--bg-hover)'}
                    onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                  >
                    <span>📞</span>
                    <span>{callsHeldBack ? 'Call (slow connection)' : 'Voice/Video Call'}</span>
                  </div>

                  {/* Go live (v2.109.0) — held back on a congested link like calls */}
                  {broadcastsEnabled && canPostHere && (
                    <div
                      onClick={() => {
                        setShowWaveMenu(false);
                        if (callsHeldBack) { showToast('Broadcasting needs a steadier connection than this one.', 'error'); return; }
                        setShowGoLive(true);
                      }}
                      style={{
                        padding: '10px 14px', cursor: 'pointer', fontSize: '0.85rem',
                        color: callsHeldBack ? 'var(--text-muted)' : '#ff6b6b', background: 'transparent',
                        display: 'flex', alignItems: 'center', gap: '8px',
                      }}
                      onMouseEnter={(e) => e.currentTarget.style.background = 'var(--bg-hover)'}
                      onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                    >
                      <span>●</span>
                      <span>Go live</span>
                    </div>
                  )}

                  {isMobile && isOwner && !waveData.topic && (
                    <div
                      onClick={() => { setShowWaveMenu(false); setTopicDraft(''); setEditingTopic(true); }}
                      style={{ padding: '10px 14px', cursor: 'pointer', fontSize: '0.85rem', color: 'var(--text-secondary)', background: 'transparent', display: 'flex', alignItems: 'center', gap: '8px' }}
                    >
                      <span>✎</span><span>Set topic</span>
                    </div>
                  )}
                  {/* Making an event (v2.168.0): it was "+ event" on a bar that's now only shown when there are pins or events. */}
                  <div
                    onClick={() => { setShowWaveMenu(false); setShowEventCreate(true); }}
                    style={{ padding: '10px 14px', cursor: 'pointer', fontSize: '0.85rem', color: 'var(--accent-teal)', background: 'transparent', display: 'flex', alignItems: 'center', gap: '8px' }}
                    onMouseEnter={(e) => e.currentTarget.style.background = 'var(--bg-hover)'}
                    onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                  >
                    <span>📅</span><span>New event</span>
                  </div>

                  {/* Tabletop role-playing (v2.158.0) */}
                  {ttrpgEnabled && table && (
                    <div
                      onClick={() => { setShowWaveMenu(false); setTtrpgModal('log'); }}
                      style={{ padding: '10px 14px', cursor: 'pointer', fontSize: '0.85rem', color: 'var(--accent-purple)', background: 'transparent', display: 'flex', alignItems: 'center', gap: '8px' }}
                      onMouseEnter={(e) => e.currentTarget.style.background = 'var(--bg-hover)'}
                      onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                    >
                      <span>🎲</span><span>Roll log</span>
                    </div>
                  )}
                  {ttrpgEnabled && table && (
                    <div
                      onClick={() => { setShowWaveMenu(false); openTablePanel('sheet'); }}
                      style={{ padding: '10px 14px', cursor: 'pointer', fontSize: '0.85rem', color: 'var(--accent-purple)', background: 'transparent', display: 'flex', alignItems: 'center', gap: '8px' }}
                      onMouseEnter={(e) => e.currentTarget.style.background = 'var(--bg-hover)'}
                      onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                    >
                      <span>📜</span><span>Character sheets</span>
                    </div>
                  )}
                  {ttrpgEnabled && table && (
                    <div
                      onClick={() => { setShowWaveMenu(false); openTablePanel('other'); }}
                      style={{ padding: '10px 14px', cursor: 'pointer', fontSize: '0.85rem', color: 'var(--accent-purple)', background: 'transparent', display: 'flex', alignItems: 'center', gap: '8px' }}
                      onMouseEnter={(e) => e.currentTarget.style.background = 'var(--bg-hover)'}
                      onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                    >
                      <span>⚔</span><span>{table.isGm ? 'GM screen' : 'Encounter, map and handouts'}</span>
                    </div>
                  )}
                  {ttrpgEnabled && table && (
                    <div
                      onClick={() => { setShowWaveMenu(false); setTablePanel(null); setShowRules(true); }}
                      style={{ padding: '10px 14px', cursor: 'pointer', fontSize: '0.85rem', color: 'var(--accent-purple)', background: 'transparent', display: 'flex', alignItems: 'center', gap: '8px' }}
                      onMouseEnter={(e) => e.currentTarget.style.background = 'var(--bg-hover)'}
                      onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                    >
                      <span>📖</span><span>Rules reference</span>
                    </div>
                  )}
                  {ttrpgEnabled && tableCanManage && (waveData?.federationState || 'local') === 'local' && waveData?.privacy !== 'crossServer' && (
                    <div
                      onClick={() => { setShowWaveMenu(false); setTtrpgModal('settings'); }}
                      style={{ padding: '10px 14px', cursor: 'pointer', fontSize: '0.85rem', color: 'var(--accent-purple)', background: 'transparent', display: 'flex', alignItems: 'center', gap: '8px' }}
                      onMouseEnter={(e) => e.currentTarget.style.background = 'var(--bg-hover)'}
                      onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                    >
                      <span>⚔</span><span>{table ? 'Table settings' : 'Make this a table'}</span>
                    </div>
                  )}

                  {/* Mark All Read */}
                  {allPings.some(m => m.is_unread && !isOwnPing(m, currentUser.id)) && (
                    <div
                      onClick={async () => {
                        setShowWaveMenu(false);
                        try {
                          const unreadPings = allPings.filter(m => m.is_unread && !isOwnPing(m, currentUser.id));
                          if (unreadPings.length === 0) return;
                          await Promise.all(unreadPings.map(m => fetchAPI(`/pings/${encodeURIComponent(m.id)}/read`, { method: 'POST' })));
                          await loadWave(true);
                          onWaveUpdate?.();
                          showToast(`Marked ${unreadPings.length} ${T.ping}${unreadPings.length !== 1 ? 's' : ''} as read`, 'success');
                        } catch (err) {
                          showToast(formatError(`Failed to mark ${T.pings} as read`), 'error');
                        }
                      }}
                      style={{
                        padding: '10px 14px', cursor: 'pointer', fontSize: '0.85rem',
                        color: 'var(--accent-amber)', background: 'transparent',
                        display: 'flex', alignItems: 'center', gap: '8px',
                      }}
                      onMouseEnter={(e) => e.currentTarget.style.background = 'var(--bg-hover)'}
                      onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                    >
                      <span>✓</span>
                      <span>Mark All Read</span>
                    </div>
                  )}

                  {/* Mute (v2.141.0): the same per-wave mute as the wave list's row menu */}
                  {onToggleMute && (
                    <div
                      onClick={async () => {
                        setShowWaveMenu(false);
                        const next = !waveData.muted;
                        setWaveData(prev => (prev ? { ...prev, muted: next } : prev));
                        if (!(await onToggleMute(waveData.id, next))) {
                          setWaveData(prev => (prev ? { ...prev, muted: !next } : prev));
                        }
                      }}
                      style={{
                        padding: '10px 14px', cursor: 'pointer', fontSize: '0.85rem',
                        color: waveData.muted ? 'var(--accent-amber)' : 'var(--text-primary)', background: 'transparent',
                        display: 'flex', alignItems: 'center', gap: '8px',
                      }}
                      onMouseEnter={(e) => e.currentTarget.style.background = 'var(--bg-hover)'}
                      onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                    >
                      <span>{waveData.muted ? '🔔' : '🔕'}</span>
                      <span>{waveData.muted ? 'Unmute' : 'Mute notifications'}</span>
                    </div>
                  )}

                  {/* Archive/Restore */}
                  <div
                    onClick={() => {
                      handleArchive();
                      setShowWaveMenu(false);
                    }}
                    style={{
                      padding: '10px 14px',
                      cursor: 'pointer',
                      fontSize: '0.85rem',
                      color: 'var(--text-primary)',
                      background: 'transparent',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '8px',
                    }}
                    onMouseEnter={(e) => e.currentTarget.style.background = 'var(--bg-hover)'}
                    onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                  >
                    <span>{waveData.is_archived ? '📬' : '📦'}</span>
                    <span>{waveData.is_archived ? 'Restore from Archive' : `Archive ${T.Wave}`}</span>
                  </div>

                  {/* Go Dark / Reveal Signal (v2.27.0) */}
                  <div
                    onClick={() => {
                      handleHide();
                      setShowWaveMenu(false);
                    }}
                    style={{
                      padding: '10px 14px',
                      cursor: 'pointer',
                      fontSize: '0.85rem',
                      color: 'var(--accent-orange)',
                      background: 'transparent',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '8px',
                    }}
                    onMouseEnter={(e) => e.currentTarget.style.background = 'var(--bg-hover)'}
                    onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                  >
                    <span>{waveData.is_hidden ? '📡' : '👻'}</span>
                    <span>{waveData.is_hidden ? GHOST_PROTOCOL.revealWave : GHOST_PROTOCOL.hideWave}</span>
                  </div>

                  {/* Decrypt (if encrypted): its owner's to do, on its own server */}
                  {waveData.encrypted && isOwner && (
                    <div
                      onClick={() => {
                        if (!decryptingWave) {
                          handleDecryptWave();
                          setShowWaveMenu(false);
                        }
                      }}
                      style={{
                        padding: '10px 14px',
                        cursor: decryptingWave ? 'wait' : 'pointer',
                        fontSize: '0.85rem',
                        color: 'var(--accent-orange)',
                        background: 'transparent',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '8px',
                        opacity: decryptingWave ? 0.6 : 1,
                      }}
                      onMouseEnter={(e) => !decryptingWave && (e.currentTarget.style.background = 'var(--bg-hover)')}
                      onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                    >
                      <span>{decryptingWave ? '⏳' : '🔓'}</span>
                      <span>Decrypt {T.Wave}</span>
                    </div>
                  )}

                  {/* Collapse/Expand All Messages — one toggle labelled for what
                      it will do (v2.74.0). Hidden when the wave has nothing long
                      enough to collapse, rather than offering a no-op. */}
                  {collapsibleIds.length > 0 && (
                    <div
                      onClick={() => {
                        if (anyCollapsed) expandAllContent(); else collapseAllContent();
                        setShowWaveMenu(false);
                      }}
                      style={{
                        padding: '10px 14px',
                        cursor: 'pointer',
                        fontSize: '0.85rem',
                        color: 'var(--text-primary)',
                        background: 'transparent',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '8px',
                      }}
                      onMouseEnter={(e) => e.currentTarget.style.background = 'var(--bg-hover)'}
                      onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                    >
                      <span>{anyCollapsed ? '▶' : '▼'}</span>
                      <span>{anyCollapsed ? 'Expand All Messages' : 'Collapse All Messages'}</span>
                    </div>
                  )}

                  {/* Members (all participants) */}
                  <div
                    onClick={() => {
                      setShowParticipants(true);
                      setShowWaveMenu(false);
                    }}
                    style={{
                      padding: '10px 14px',
                      cursor: 'pointer',
                      fontSize: '0.85rem',
                      color: 'var(--text-primary)',
                      background: 'transparent',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '8px',
                      borderTop: '1px solid var(--border-subtle)',
                    }}
                    onMouseEnter={(e) => e.currentTarget.style.background = 'var(--bg-hover)'}
                    onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                  >
                    <span>👥</span>
                    <span>Members ({participants.length})</span>
                  </div>

                  {/* Who can see this (v2.134.0): a wave in a Community channel. */}
                  {waveData.channelId && waveData.communityId && (
                    <div
                      onClick={() => { setShowWaveMenu(false); setShowAudience(true); }}
                      style={{
                        padding: '10px 14px', cursor: 'pointer', fontSize: '0.85rem', color: 'var(--text-primary)',
                        background: 'transparent', display: 'flex', alignItems: 'center', gap: '8px',
                      }}
                      onMouseEnter={(e) => e.currentTarget.style.background = 'var(--bg-hover)'}
                      onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                    >
                      <span>👁</span>
                      <span>Who can see this</span>
                    </div>
                  )}

                  {/* New wave with these people (v2.132.0): the same group, nobody asked again. */}
                  {/* v2.138.0: with its people on other servers too, who are asked again. */}
                  {onNewWaveWithPeople && (waveData.group?.id
                    || (!waveData.channelId && participants.length >= 2 && (
                      (waveData.privacy === 'private' && (waveData.federationState || 'local') === 'local')
                      || (waveData.privacy === 'crossServer' && waveData.federationState === 'origin' && waveData.federationAudience !== 'everyone')))) && (
                    <div
                      onClick={() => { setShowWaveMenu(false); onNewWaveWithPeople(wave.id, (waveData.travellers || []).map(t => `@${t.address}`)); }}
                      style={{
                        padding: '10px 14px', cursor: 'pointer', fontSize: '0.85rem', color: 'var(--text-primary)',
                        background: 'transparent', display: 'flex', alignItems: 'center', gap: '8px',
                      }}
                      onMouseEnter={(e) => e.currentTarget.style.background = 'var(--bg-hover)'}
                      onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                    >
                      <span>＋</span>
                      <span>New {T.wave} with these people</span>
                    </div>
                  )}

                  {/* Settings (creator only) */}
                  {waveData.can_edit && (
                    <>
                      <div
                        onClick={() => {
                          setShowSettings(true);
                          setShowWaveMenu(false);
                        }}
                        style={{
                          padding: '10px 14px',
                          cursor: 'pointer',
                          fontSize: '0.85rem',
                          color: 'var(--accent-teal)',
                          background: 'transparent',
                          display: 'flex',
                          alignItems: 'center',
                          gap: '8px',
                          borderTop: '1px solid var(--border-subtle)',
                        }}
                        onMouseEnter={(e) => e.currentTarget.style.background = 'var(--bg-hover)'}
                        onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                      >
                        <span>⚙</span>
                        <span>{T.Wave} Settings</span>
                      </div>

                      {/* Delete (creator only) */}
                      <div
                        onClick={() => {
                          handleDeleteWave();
                          setShowWaveMenu(false);
                        }}
                        style={{
                          padding: '10px 14px',
                          cursor: 'pointer',
                          fontSize: '0.85rem',
                          color: 'var(--accent-orange)',
                          background: 'transparent',
                          display: 'flex',
                          alignItems: 'center',
                          gap: '8px',
                        }}
                        onMouseEnter={(e) => e.currentTarget.style.background = 'var(--bg-hover)'}
                        onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                      >
                        <span>✕</span>
                        <span>Delete {T.Wave}</span>
                      </div>
                    </>
                  )}
                </div>
              </div>
            )}
          </div>
          {/* Call indicator badge (when call is active in THIS wave) */}
          {voiceCall.callActive && voiceCall.serverParticipantCount > 0 && voiceCall.activeCallWaveId === wave.id && (
            <div
              onClick={openCallModal}
              style={{
                padding: '4px 10px',
                background: 'var(--accent-green-bg)',
                border: '1px solid var(--accent-green)',
                borderRadius: '3px',
                cursor: 'pointer',
                fontSize: '0.75rem',
                color: 'var(--accent-green)',
                fontFamily: 'monospace',
                fontWeight: 'bold',
                display: 'flex',
                alignItems: 'center',
                gap: '6px',
              }}
              title="Join call"
            >
              <span>📞</span>
              <span>{voiceCall.serverParticipantCount}</span>
            </div>
          )}
          {/* Dock call button (v2.6.1) - only show in the wave where call is active */}
          {voiceCall.connectionState === 'connected' && voiceCall.roomName === wave.id && (
            <button
              onClick={() => {
                if (voiceCall.isDocked) {
                  voiceCall.hideDock();
                } else {
                  voiceCall.showDock();
                  setShowCallModal(false); // Close modal when docking to avoid dual LiveKitRoom
                }
              }}
              style={{
                padding: '4px 10px',
                background: voiceCall.isDocked ? 'var(--accent-teal-bg)' : 'transparent',
                border: '1px solid var(--accent-teal)',
                borderRadius: '3px',
                cursor: 'pointer',
                fontSize: '0.75rem',
                color: 'var(--accent-teal)',
                fontFamily: 'monospace',
                fontWeight: 'bold',
              }}
              title={voiceCall.isDocked ? 'Hide docked call' : 'Dock call window'}
            >
              {voiceCall.isDocked ? '📍 Docked' : '📌 Dock'}
            </button>
          )}
          {/* Privacy badge (always visible, farthest right) */}
          <PrivacyBadge wave={{ ...wave, ...(waveData || {}) }} compact={isMobile}
            onClick={waveData?.channelId && waveData?.communityId ? () => setShowAudience(true) : null} />
        </div>
      </div>


      {/* Expanded Participants Panel */}
      {showParticipants && participants.length > 0 && (
        <div style={{
          padding: isMobile ? '12px' : '12px 20px',
          borderBottom: '1px solid var(--border-subtle)',
          background: 'var(--bg-surface)',
          display: 'flex',
          flexDirection: 'column',
          gap: '8px',
          flexShrink: 0
        }}>
          {/* Header with Invite button and close */}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '4px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <div style={{ color: 'var(--text-dim)', fontSize: '0.7rem', fontFamily: 'monospace' }}>
                PARTICIPANTS ({participants.length})
              </div>
              <button
                onClick={() => setShowParticipants(false)}
                title="Close"
                style={{
                  background: 'transparent', border: 'none',
                  color: 'var(--text-muted)', cursor: 'pointer',
                  fontSize: '0.8rem', padding: '0 2px', lineHeight: 1,
                }}
              >✕</button>
            </div>
            <div style={{ display: 'flex', gap: '8px' }}>
              {/* Invite button - only for private waves by creator, or any wave by participants.
                  Into another server's wave, only its owner there invites (v2.185.9). */}
              {!isCopy && ((waveData?.privacy === 'private' && isOwner) ||
                (waveData?.privacy !== 'private' && participants.some(p => p.id === currentUser?.id))) && (
                <button
                  onClick={() => setShowInviteModal(true)}
                  style={{
                    padding: isMobile ? '6px 10px' : '4px 8px',
                    minHeight: isMobile ? '36px' : 'auto',
                    background: 'var(--accent-teal)20',
                    border: '1px solid var(--accent-teal)',
                    color: 'var(--accent-teal)',
                    cursor: 'pointer',
                    fontFamily: 'monospace',
                    fontSize: '0.65rem',
                  }}
                >
                  + INVITE
                </button>
              )}
              {/* Leave button for non-creators */}
              {!isOwner && participants.some(p => p.id === currentUser?.id) && (
                <button
                  onClick={async () => {
                    if (await askConfirm(CONFIRM_DIALOG.leaveWaveAsk(waveData?.title || wave.title || ''))) {
                      try {
                        // A group wave: leaving it can mean the whole group (v2.132.0).
                        await withGroupScope((scope) => fetchAPI(`/waves/${wave.id}/participants/${encodeURIComponent(currentUser.id)}${scope ? `?scope=${scope}` : ''}`, { method: 'DELETE' }), { action: 'remove', who: 'You' });
                        showToast(`You have left the ${T.wave}`, 'success');
                        onBack();
                      } catch (err) {
                        if (err?.cancelled) return;
                        showToast(err.message || formatError(`Failed to leave ${T.wave}`), 'error');
                      }
                    }
                  }}
                  style={{
                    padding: isMobile ? '6px 10px' : '4px 8px',
                    minHeight: isMobile ? '36px' : 'auto',
                    background: 'var(--accent-orange)20',
                    border: '1px solid var(--accent-orange)',
                    color: 'var(--accent-orange)',
                    cursor: 'pointer',
                    fontFamily: 'monospace',
                    fontSize: '0.65rem',
                  }}
                >
                  LEAVE
                </button>
              )}
            </div>
          </div>
          {/* Asked but not yet in (v2.130.0). They see nothing of the wave
              until they accept; the inviter or the owner can withdraw. */}
          {(waveData?.invited || []).map(inv => (
            <div key={`invited-${inv.id}`} style={{
              display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px',
              padding: '8px 12px', background: 'var(--bg-elevated)', border: '1px dashed var(--border-primary)',
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flex: 1, minWidth: 0 }}>
                <Avatar letter={inv.avatar || (inv.remote ? inv.handle?.[0] : inv.name?.[0]) || '?'} color="var(--text-dim)" size={isMobile ? 32 : 28} />
                <div style={{ color: 'var(--text-secondary)', fontSize: isMobile ? '0.85rem' : '0.8rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {inv.name || inv.handle}
                </div>
              </div>
              <span style={{ padding: '2px 6px', border: '1px solid var(--border-primary)', fontSize: '0.6rem', color: 'var(--text-dim)', fontFamily: 'monospace' }}>INVITED</span>
              {(inv.invitedBy === currentUser?.id || isOwner) && (
                <button
                  onClick={async () => {
                    try {
                      await fetchAPI(`/wave-invitations/${inv.invitationId}`, { method: 'DELETE' });
                      showToast('Invitation withdrawn', 'success');
                      loadWave(true);
                    } catch (err) {
                      showToast(err.message || 'Could not withdraw the invitation', 'error');
                    }
                  }}
                  style={{
                    padding: isMobile ? '6px 10px' : '2px 8px', background: 'transparent', cursor: 'pointer',
                    border: '1px solid var(--border-primary)', color: 'var(--text-secondary)',
                    fontFamily: 'monospace', fontSize: '0.6rem',
                  }}
                >WITHDRAW</button>
              )}
            </div>
          ))}
          {/* In it on other servers (v2.138.0), as this server knows them. Removing
              one asks their server to take them off its copy. */}
          {(waveData?.travellers || []).map(t => (
            <div key={`traveller-${t.address}`} style={{
              display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px',
              padding: '8px 12px', background: 'var(--bg-elevated)', border: '1px solid var(--border-subtle)',
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flex: 1, minWidth: 0 }}>
                <Avatar letter={t.avatar || (t.displayName || t.handle)?.[0] || '?'} color="var(--accent-teal)" size={isMobile ? 32 : 28} />
                <div style={{ minWidth: 0 }}>
                  <div style={{ color: 'var(--text-primary)', fontSize: isMobile ? '0.85rem' : '0.8rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {plainText(t.displayName || t.handle)}
                  </div>
                  <div style={{ color: 'var(--text-dim)', fontSize: '0.65rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>@{t.address}</div>
                </div>
              </div>
              <span style={{ padding: '2px 6px', border: '1px solid var(--accent-teal)', fontSize: '0.6rem', color: 'var(--accent-teal)', fontFamily: 'monospace' }}>◇ TRAVELER</span>
              {(isOwner || waveData?.can_edit) && (
                <button
                  onClick={async () => {
                    try {
                      const done = await fetchAPI(`/waves/${wave.id}/travellers/${encodeURIComponent(t.address)}`, { method: 'DELETE' });
                      showToast(done?.pending ? `@${t.address} removed here. Their server hasn't confirmed it yet.` : `@${t.address} removed`, 'success');
                      loadWave(true);
                    } catch (err) {
                      showToast(err?.data?.error || err.message || 'Could not remove them', 'error');
                    }
                  }}
                  style={{
                    padding: isMobile ? '6px 10px' : '2px 8px', background: 'transparent', cursor: 'pointer',
                    border: '1px solid var(--border-primary)', color: 'var(--text-secondary)',
                    fontFamily: 'monospace', fontSize: '0.6rem',
                  }}
                >REMOVE</button>
              )}
            </div>
          ))}
          {participants.map(p => {
            const latestPing = allPings.length > 0 ? allPings[allPings.length - 1] : null;
            const hasReadLatest = latestPing ? (latestPing.readBy || (latestPing.isRemote ? [] : [latestPing.author_id])).includes(p.id) : true;
            const isCurrentUser = p.id === currentUser?.id;
            const isAlreadyContact = isContact(p.id);
            const hasSentRequest = hasSentRequestTo(p.id);
            const hasReceivedRequest = hasReceivedRequestFrom(p.id);
            const userBlocked = isBlocked(p.id);
            const userMuted = isMuted(p.id);
            // v2.149.0: in an encrypted wave, each member's key can be compared and verified.
            const showKeys = waveData?.encrypted && e2ee.isE2EEEnabled && !isCurrentUser && !p.isRemote;
            const keyOpen = showKeys && keyPanelFor === p.id;

            return (
              <React.Fragment key={p.id}>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '8px',
                  padding: '8px 12px',
                  background: userBlocked ? 'var(--accent-orange)10' : 'var(--bg-elevated)',
                  border: `1px solid ${userBlocked ? 'var(--accent-orange)40' : 'var(--border-subtle)'}`,
                }}
              >
                {/* Participant Info */}
                <div
                  style={{ display: 'flex', alignItems: 'center', gap: '8px', flex: 1, minWidth: 0, cursor: onShowProfile ? 'pointer' : 'default' }}
                  onClick={onShowProfile ? () => onShowProfile(p.id) : undefined}
                  title={onShowProfile ? 'View profile' : undefined}
                >
                  <Avatar letter={p.avatar || p.name?.[0] || '?'} color={isCurrentUser ? 'var(--accent-amber)' : 'var(--accent-teal)'} size={isMobile ? 32 : 28} />
                  <div style={{ minWidth: 0 }}>
                    <div style={{
                      color: userBlocked ? 'var(--accent-orange)' : userMuted ? 'var(--text-dim)' : 'var(--text-primary)',
                      fontSize: isMobile ? '0.85rem' : '0.8rem',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}>
                      {p.name}
                      {isCurrentUser && <span style={{ color: 'var(--accent-amber)', marginLeft: '4px' }}>(you)</span>}
                      {userBlocked && <span style={{ color: 'var(--accent-orange)', marginLeft: '4px', fontSize: '0.65rem' }}>⊘ BLOCKED</span>}
                      {userMuted && !userBlocked && <span style={{ color: 'var(--text-dim)', marginLeft: '4px', fontSize: '0.65rem' }}>🔇 MUTED</span>}
                    </div>
                    {showKeys && (
                      <button
                        onClick={(e) => { e.stopPropagation(); setKeyPanelFor(keyOpen ? null : p.id); }}
                        aria-expanded={keyOpen}
                        title="Encryption key fingerprint"
                        style={{
                          display: 'block', maxWidth: '100%', marginTop: '2px', padding: isMobile ? '4px 0' : 0,
                          background: 'transparent', border: 'none', cursor: 'pointer',
                          fontFamily: 'monospace', fontSize: '0.6rem', color: 'var(--text-dim)', textAlign: 'left',
                        }}
                      >{keyOpen ? '▾' : '▸'} {KEY_FINGERPRINT.showKey}<KeyStandingBadge short standing={e2ee.keyStandingOf(p.id)} /></button>
                    )}
                  </div>
                </div>

                {/* Read Status */}
                <div style={{
                  padding: '2px 6px',
                  background: hasReadLatest ? 'var(--accent-green)20' : 'var(--border-subtle)',
                  border: `1px solid ${hasReadLatest ? 'var(--accent-green)50' : 'var(--border-primary)'}`,
                  fontSize: '0.6rem',
                  color: hasReadLatest ? 'var(--accent-green)' : 'var(--text-dim)',
                  fontFamily: 'monospace',
                }}>
                  {hasReadLatest ? '✓ READ' : '○ UNREAD'}
                </div>

                {/* Contact Action Button */}
                {!isCurrentUser && (
                  <>
                    {isAlreadyContact ? (
                      <span style={{
                        padding: '2px 8px',
                        background: 'var(--accent-green)20',
                        border: '1px solid var(--accent-green)50',
                        fontSize: '0.6rem',
                        color: 'var(--accent-green)',
                        fontFamily: 'monospace',
                      }}>✓ CONTACT</span>
                    ) : hasSentRequest ? (
                      <span style={{
                        padding: '2px 8px',
                        background: 'var(--accent-amber)20',
                        border: '1px solid var(--accent-amber)50',
                        fontSize: '0.6rem',
                        color: 'var(--accent-amber)',
                        fontFamily: 'monospace',
                      }}>PENDING</span>
                    ) : hasReceivedRequest ? (
                      <button
                        onClick={() => handleAcceptRequest(p)}
                        style={{
                          padding: isMobile ? '6px 10px' : '4px 8px',
                          minHeight: isMobile ? '36px' : 'auto',
                          background: 'var(--accent-teal)20',
                          border: '1px solid var(--accent-teal)',
                          color: 'var(--accent-teal)',
                          cursor: 'pointer',
                          fontFamily: 'monospace',
                          fontSize: '0.6rem',
                        }}
                      >ACCEPT</button>
                    ) : (
                      <button
                        onClick={() => handleQuickSendRequest(p)}
                        style={{
                          padding: isMobile ? '6px 10px' : '4px 8px',
                          minHeight: isMobile ? '36px' : 'auto',
                          background: 'transparent',
                          border: '1px solid var(--accent-teal)50',
                          color: 'var(--accent-teal)',
                          cursor: 'pointer',
                          fontFamily: 'monospace',
                          fontSize: '0.6rem',
                        }}
                      >+ ADD</button>
                    )}
                  </>
                )}

                {/* Moderation Menu Button */}
                {!isCurrentUser && (
                  <div style={{ position: 'relative' }}>
                    <button
                      onClick={(e) => { e.stopPropagation(); setShowModMenu(showModMenu === p.id ? null : p.id); }}
                      style={{
                        padding: isMobile ? '6px 8px' : '4px 6px',
                        minHeight: isMobile ? '36px' : 'auto',
                        minWidth: isMobile ? '36px' : 'auto',
                        background: showModMenu === p.id ? 'var(--border-subtle)' : 'transparent',
                        border: '1px solid var(--border-primary)',
                        color: 'var(--text-dim)',
                        cursor: 'pointer',
                        fontFamily: 'monospace',
                        fontSize: '0.8rem',
                      }}
                      title="Moderation options"
                    >⋮</button>

                    {/* Moderation Dropdown Menu */}
                    {showModMenu === p.id && (
                      <div
                        onClick={(e) => e.stopPropagation()}
                        style={{
                          position: 'absolute',
                          top: '100%',
                          right: 0,
                          marginTop: '4px',
                          background: 'var(--bg-surface)',
                          border: '1px solid var(--border-primary)',
                          zIndex: 100,
                          minWidth: '120px',
                        }}>
                        <button
                          onClick={() => handleToggleMute(p)}
                          style={{
                            width: '100%',
                            padding: isMobile ? '12px' : '8px 12px',
                            background: 'transparent',
                            border: 'none',
                            borderBottom: '1px solid var(--border-subtle)',
                            color: userMuted ? 'var(--accent-green)' : 'var(--text-dim)',
                            cursor: 'pointer',
                            fontFamily: 'monospace',
                            fontSize: '0.7rem',
                            textAlign: 'left',
                          }}
                        >
                          {userMuted ? '🔊 UNMUTE' : '🔇 MUTE'}
                        </button>
                        <button
                          onClick={() => handleToggleBlock(p)}
                          style={{
                            width: '100%',
                            padding: isMobile ? '12px' : '8px 12px',
                            background: 'transparent',
                            border: 'none',
                            borderBottom: isOwner ? '1px solid var(--border-subtle)' : 'none',
                            color: userBlocked ? 'var(--accent-green)' : 'var(--accent-orange)',
                            cursor: 'pointer',
                            fontFamily: 'monospace',
                            fontSize: '0.7rem',
                            textAlign: 'left',
                          }}
                        >
                          {userBlocked ? '✓ UNBLOCK' : '⊘ BLOCK'}
                        </button>
                        {/* Remove from wave - only for wave creator */}
                        {isOwner && (
                          <button
                            onClick={async () => {
                              if (await askConfirm(CONFIRM_DIALOG.removeParticipantAsk(p.name, waveData?.title || wave.title || ''))) {
                                try {
                                  await withGroupScope((scope) => fetchAPI(`/waves/${wave.id}/participants/${encodeURIComponent(p.id)}${scope ? `?scope=${scope}` : ''}`, { method: 'DELETE' }), { action: 'remove', who: p.name });
                                  showToast(`${p.name} removed from ${T.wave}`, 'success');
                                  setShowModMenu(null);
                                  loadWave(); // Refresh participants
                                } catch (err) {
                                  if (err?.cancelled) return;
                                  showToast(err.message || formatError('Failed to remove participant'), 'error');
                                }
                              }
                            }}
                            style={{
                              width: '100%',
                              padding: isMobile ? '12px' : '8px 12px',
                              background: 'transparent',
                              border: 'none',
                              color: 'var(--accent-orange)',
                              cursor: 'pointer',
                              fontFamily: 'monospace',
                              fontSize: '0.7rem',
                              textAlign: 'left',
                            }}
                          >
                            ✕ REMOVE
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
              {keyOpen && (
                <div style={{ padding: '10px 12px', background: 'var(--bg-elevated)', border: '1px solid var(--border-subtle)', borderTop: 'none' }}>
                  <PersonKey userId={p.id} name={p.name} isMobile={isMobile} />
                </div>
              )}
              </React.Fragment>
            );
          })}
        </div>
      )}

      <LiveBroadcastBar waveId={wave?.id} fetchAPI={fetchAPI} currentUserId={currentUser?.id} />

      {/* Pinned pings + upcoming events (v2.74.0). Deliberately OUTSIDE the
          message scroller below: as strips inside it they sat above the oldest
          loaded ping, so in a wave with thousands of messages you could never
          scroll far enough to reach them. */}
      <WaveContextBar
        waveId={wave?.id}
        fetchAPI={fetchAPI}
        isMobile={isMobile}
        reloadTrigger={`${reloadTrigger}-${eventsReload}-${pinsReload}`}
        onOpenEvent={setSelectedEvent}
        onCreateEvent={() => setShowEventCreate(true)}
        decryptPins={decryptMessages}
        onScrollToPing={scrollToPing}
        onUnpin={() => loadWave(true)}
        showToast={showToast}
      />

      {/* Key notices (v2.143.0), outside the scroller so they can't be lost above old pings. */}
      {waveData?.encrypted && keyChangedPeople.length > 0 && (
        <KeyChangeNotice
          people={keyChangedPeople}
          onAcknowledge={() => keyChangedPeople.forEach(p => e2ee.acknowledgeKeyChange(p.id))}
        />
      )}
      {waveData?.encrypted && e2ee.isUnlocked && e2ee.hasUnreadableKey?.(wave.id) && <UnreadableKeyNotice />}
      {waveData?.encrypted && waveData?.rekeyNeeded && (
        <RekeyPendingNotice canRotate={!!waveData?.canRotateKey && e2ee.isUnlocked} />
      )}

      {/* A call going on in this wave (v2.145.0). The header's small 📞 count
          was all there was, and it was easy to miss. Follows call_presence. */}
      {activeCall?.participantCount > 0 && !(voiceCall.roomName === wave.id && voiceCall.connectionState !== 'disconnected') && (
        <div data-wave-call-banner="" style={{
          display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap',
          padding: '8px 12px', margin: isMobile ? '6px 8px 0' : '8px 12px 0',
          background: 'var(--accent-green-bg)', border: '1px solid var(--accent-green)',
          color: 'var(--accent-green)', fontFamily: 'monospace', fontSize: '0.85rem',
        }}>
          <span style={{ flex: 1, minWidth: '160px' }}>
            📞 A call is going on here · {activeCall.participantCount} {activeCall.participantCount === 1 ? 'person' : 'people'} in it
          </span>
          <button onClick={openCallModal} style={{
            padding: isMobile ? '8px 16px' : '6px 14px', minHeight: isMobile ? '40px' : 'auto',
            background: 'var(--accent-green)', border: 'none', color: 'var(--bg-base)',
            cursor: 'pointer', fontFamily: 'monospace', fontWeight: 'bold',
          }}>JOIN</button>
        </div>
      )}

      {/* E2EE: a wave still encrypting its older pings. Encryption is
          enabled from wave settings; the old in-wave notice for that never
          showed (v2.8.0–v2.143.0) and was removed rather than revived on
          every unencrypted wave. Outside the scroller, like the key notices. */}
      {e2ee.isE2EEEnabled && waveData?.encryptionState === 2 && encryptionStatus?.encryptionState === 2 && (
        <PartialEncryptionBanner
          remaining={encryptionStatus.remaining || 0}
          progress={encryptionStatus.progress || 0}
          participantsWithE2EE={encryptionStatus.readyCount || 0}
          totalParticipants={encryptionStatus.totalParticipants || 0}
          onContinue={isOwner && e2ee.isUnlocked ? handleContinueEncryption : undefined}
          isContinuing={isEncryptingBatch}
        />
      )}

      {/* Watch Party Banner (v2.14.0). Above the messages since v2.155.3: inside
          the scroller it was out of sight in any long wave. */}
      {activeWatchParty && (
        <WatchPartyBanner
          party={activeWatchParty}
          isHost={activeWatchParty.hostId === currentUser?.id}
          onJoin={() => onJoinWatchParty?.(activeWatchParty.id)}
          onEnd={() => onEndWatchParty?.(activeWatchParty.id)}
          isMobile={isMobile}
        />
      )}

      {/* Messages */}
      <div ref={messagesRef} style={{ flex: 1, minHeight: 0, overflowY: 'auto', overflowX: 'hidden', padding: isMobile ? '12px' : '20px' }}>

        {/* Load Older Messages Button */}
        {hasMoreMessages && (
          <div style={{ textAlign: 'center', marginBottom: '16px' }}>
            <button
              onClick={loadMoreMessages}
              disabled={loadingMore}
              style={{
                padding: isMobile ? '10px 20px' : '8px 16px',
                background: 'transparent',
                border: '1px solid var(--border-primary)',
                color: loadingMore ? 'var(--text-muted)' : 'var(--accent-green)',
                cursor: loadingMore ? 'wait' : 'pointer',
                fontFamily: 'monospace',
                fontSize: isMobile ? '0.85rem' : '0.75rem',
              }}
            >
              {loadingMore ? 'Loading...' : `↑ Load older ${T.pings} (${(waveData.total_messages || 0) - allPings.length} more)`}
            </button>
          </div>
        )}
        {pings.map((msg, i) => {
          // Group with the nearest ping still on screen: a deleted or expired
          // one above is not drawn, and grouping with it left the next ping
          // without its author's name (v2.122.0).
          let p = i - 1;
          while (p >= 0 && pings[p].deleted) p--;
          const prev = pings[p];
          const isFirstInGroup = !prev ||
            !sameAuthor(prev, msg) ||
            (new Date(msg.created_at) - new Date(prev.created_at)) > 5 * 60 * 1000;
          const parentPing = msg.parent_id ? parentMap.get(msg.parent_id) : null;
          const threadReplyCount = replyCountMap.get(msg.id) || 0;
          return (
            <Message key={msg.id} message={msg} isFirstInGroup={isFirstInGroup} parentPing={parentPing} threadReplyCount={threadReplyCount}
              onOpenEvent={setSelectedEvent} waveEncrypted={!!waveData?.encrypted} showToast={showToast}
              onReply={repliesAllowed ? setReplyingTo : null} onDelete={handleDeleteMessage}
              onEdit={handleStartEdit} onSaveEdit={handleSaveEdit} onCancelEdit={handleCancelEdit}
              editingMessageId={editingMessageId} editContent={editContent} setEditContent={setEditContent}
              currentUserId={currentUser?.id} highlightId={replyingTo?.id}
              collapsed={collapsed} onToggleCollapse={toggleThreadCollapse} isMobile={isMobile}
              contentCollapsed={contentCollapsed} onToggleContentCollapse={toggleContentCollapse}
              onReact={reactionsAllowed ? handleReaction : null} onMessageClick={handleMessageClick} participants={participants}
              contacts={contacts} onShowProfile={onShowProfile} onReport={handleReportMessage}
              onOpenThread={openThreadHere} canRemovePings={canRemovePings}
              onShare={handleSharePing} wave={wave || waveData}
              onNavigateToWave={onNavigateToWave} currentWaveId={wave.id}
              autoFocusMessages={currentUser?.preferences?.autoFocusMessages === true}
              fetchAPI={fetchAPI}
              currentUser={currentUser} moveSource={moveSource} onStartMove={onStartMove} onCompleteMove={onCompleteMove}
              onTogglePin={handleTogglePin}
              onScrollToMessage={(msgId) => {
                const el = messagesRef.current?.querySelector(`[data-message-id="${msgId}"]`);
                if (!el) return;
                el.scrollIntoView({ behavior: 'smooth', block: 'center' });
                el.style.transition = 'background 0.1s';
                el.style.background = 'var(--accent-amber)18';
                setTimeout(() => { el.style.background = ''; }, 1200);
              }} />
          );
        })}
      </div>

      {/* Pull-to-refresh indicator (v2.78.0). Below the list, because the
          gesture is a pull UP from the bottom — an indicator at the top would
          be pointing at the wrong end of the wave. */}
      {isMobile && (pullDistance > 0 || refreshing) && (
        <div
          aria-hidden="true"
          style={{
            // Fixed height, not one that grows with the pull. Tying it to
            // pullDistance meant that early in a gesture the box was shorter
            // than its own text and `overflow: hidden` sliced the label in
            // half — the words only appeared if you happened to pull far
            // enough. Progress is shown by fading in instead, which cannot
            // clip anything.
            height: 26,
            flexShrink: 0,
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            color: 'var(--accent-green)', fontFamily: 'monospace', fontSize: '0.65rem',
            letterSpacing: '0.1em', whiteSpace: 'nowrap',
            opacity: refreshing ? 1 : Math.max(0.45, Math.min(pullDistance / 60, 1)),
          }}
        >
          {refreshing ? '⟳ REFRESHING…' : (pullDistance >= 60 ? '↻ RELEASE TO REFRESH' : '↑ PULL UP TO REFRESH')}
        </div>
      )}

      {/* Typing Indicator */}
      {typingUsers && Object.keys(typingUsers).length > 0 && (
        <div style={{
          padding: isMobile ? '8px 12px' : '6px 20px',
          color: 'var(--text-dim)',
          fontSize: isMobile ? '0.85rem' : '0.75rem',
          fontStyle: 'italic',
          borderTop: '1px solid var(--bg-hover)',
          background: 'var(--bg-elevated)',
        }}>
          {Object.values(typingUsers).map(u => u.name).join(', ')} {Object.keys(typingUsers).length === 1 ? 'is' : 'are'} typing...
        </div>
      )}

      {/* Compose */}
      <div
        ref={composeRef}
        onDragOver={(e) => {
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={(e) => {
          e.preventDefault();
          setDragOver(false);
        }}
        onDrop={(e) => {
          e.preventDefault();
          setDragOver(false);
          const file = e.dataTransfer.files?.[0];
          if (file) {
            handleFileUpload(file);
          }
        }}
        style={{
          flexShrink: 0,
          padding: isMobile ? '4px 6px' : '6px 10px',
          // Not the safe-area inset (v2.168.1): on a phone the bottom navigation
          // is always below the message box and already makes room for the
          // gesture bar, so adding it here too left a gap under the box.
          paddingBottom: isMobile ? '4px' : '6px',
          background: dragOver ? 'linear-gradient(0deg, var(--bg-hover), var(--border-subtle))' : 'linear-gradient(0deg, var(--bg-surface), var(--bg-hover))',
          borderTop: dragOver ? '2px dashed var(--accent-orange)' : '1px solid var(--border-subtle)',
          transition: 'all 0.2s ease',
        }}>
        {replyingTo && (
          <div style={{
            padding: isMobile ? '10px 14px' : '8px 12px',
            marginBottom: '10px', background: 'var(--bg-elevated)',
            border: `1px solid ${config.color}40`, display: 'flex', justifyContent: 'space-between', alignItems: 'center',
          }}>
            <div>
              <span style={{ color: 'var(--text-muted)', fontSize: isMobile ? '0.85rem' : '0.7rem' }}>REPLYING TO </span>
              <span style={{ color: config.color, fontSize: isMobile ? '0.9rem' : '0.75rem' }}>{replyingTo.sender_name}</span>
            </div>
            <button onClick={() => setReplyingTo(null)} style={{
              background: 'none', border: 'none', color: 'var(--text-dim)', cursor: 'pointer',
              minHeight: isMobile ? '44px' : 'auto',
              minWidth: isMobile ? '44px' : 'auto',
              padding: isMobile ? '12px' : '4px',
              fontSize: isMobile ? '1.2rem' : '1rem',
            }}>✕</button>
          </div>
        )}
        {dragOver && (
          <div style={{
            padding: '12px',
            marginBottom: '10px',
            background: 'var(--accent-orange)15',
            border: '2px dashed var(--accent-orange)',
            textAlign: 'center',
            color: 'var(--accent-orange)',
            fontSize: '0.85rem',
            fontFamily: 'monospace',
          }}>
            Drop file to upload
          </div>
        )}
        {/* Media Recorder (v2.7.0) */}
        {showMediaRecorder && (
          <MediaRecorder
            type={showMediaRecorder}
            onRecordingComplete={handleMediaRecordingComplete}
            onCancel={() => setShowMediaRecorder(null)}
            isMobile={isMobile}
          />
        )}
        {/* Media Upload Status Indicator */}
        {uploadingMedia && mediaUploadStatus && (
          <div style={{
            padding: '12px 16px',
            marginBottom: '10px',
            background: 'var(--accent-amber)15',
            border: '1px solid var(--accent-amber)',
            borderRadius: '6px',
            display: 'flex',
            alignItems: 'center',
            gap: '10px',
            color: 'var(--accent-amber)',
            fontSize: '0.85rem',
            fontFamily: 'monospace',
          }}>
            <span style={{
              display: 'inline-block',
              width: '16px',
              height: '16px',
              border: '2px solid var(--accent-amber)',
              borderTopColor: 'transparent',
              borderRadius: '50%',
              animation: 'spin 1s linear infinite',
            }} />
            {mediaUploadStatus}
            <style>{`
              @keyframes spin {
                to { transform: rotate(360deg); }
              }
            `}</style>
          </div>
        )}
        {/* Camera Capture (v2.7.0) */}
        {showCameraCapture && (
          <CameraCapture
            onCapture={(file) => {
              setShowCameraCapture(false);
              handleImageUpload(file);
            }}
            onCancel={() => setShowCameraCapture(false)}
            isMobile={isMobile}
          />
        )}
        {!canPostHere ? (
          <div style={{
            padding: '14px 16px', borderTop: '1px solid var(--border-subtle)',
            color: 'var(--text-dim)', fontSize: '0.8rem', textAlign: 'center',
            fontFamily: "'Courier New', monospace", background: 'var(--bg-elevated)',
          }}>
            📢 {`Announcements only — the ${T.wave} owner and moderators post here`}
          </div>
        ) : (
        <MessageComposer
          ref={composerRef}
          participants={participants}
          contacts={contacts}
          currentUser={currentUser}
          isMobile={isMobile}
          onSend={handleSendMessage}
          onTyping={handleTyping}
          onImageUpload={(file, helpers) => {
            handleImageUpload(file);
          }}
          onFileUpload={(file, helpers) => {
            handleFileUpload(file);
          }}
          onPaste={(e, helpers) => {
            const items = e.clipboardData?.items;
            if (!items) return;
            for (const item of items) {
              if (item.type.startsWith('image/')) {
                e.preventDefault();
                const file = item.getAsFile();
                if (file) handleImageUpload(file);
                return;
              }
            }
          }}
          placeholder={replyingTo ? `Reply to ${replyingTo.sender_name}...` : undefined}
          uploading={uploading}
          uploadingMedia={uploadingMedia}
          mediaUploadStatus={mediaUploadStatus}
          onGifClick={() => setShowGifSearch(true)}
          onCameraClick={() => setShowCameraCapture(true)}
          onAudioRecord={() => setShowMediaRecorder(showMediaRecorder === 'audio' ? null : 'audio')}
          onVideoRecord={() => setShowMediaRecorder(showMediaRecorder === 'video' ? null : 'video')}
          plexConnections={plexConnections}
          onPlexClick={() => setShowPlexBrowser(true)}
          onDiceClick={table ? () => setTtrpgModal('dice') : undefined}
          onSheetsClick={table ? () => openTablePanel('sheet') : undefined}
          fetchAPI={fetchAPI}
          expiry={pingExpiry}
          waveTtl={waveData?.pingTtl || null}
          onExpiryChange={setPingExpiry}
        />
        )}
      </div>

      <WaveAudienceModal isOpen={showAudience} onClose={() => setShowAudience(false)} waveId={wave.id}
        fetchAPI={fetchAPI} showToast={showToast} isMobile={isMobile} currentUserId={currentUser?.id}
        onChanged={() => { loadWave(true); onWaveUpdate?.(); }} />

      <WaveSettingsModal isOpen={showSettings} onClose={() => setShowSettings(false)}
        wave={waveData} groups={groups} fetchAPI={fetchAPI} showToast={showToast}
        onUpdate={() => { loadWave(true); onWaveUpdate?.(); }}
        participants={participants}
        showParticipants={showParticipants}
        setShowParticipants={setShowParticipants}
        federationEnabled={federationEnabled}
        currentUserId={currentUser?.id}
        isAdmin={canAccess(currentUser, 'admin')}
        canOpenToServer={canAccess(currentUser, 'moderator')}
        onFederate={() => { setShowSettings(false); setShowFederateModal(true); }}
        isMobile={isMobile} />

      <DeleteConfirmModal
        isOpen={showDeleteConfirm}
        onClose={() => setShowDeleteConfirm(false)}
        waveTitle={waveData.title}
        onConfirm={confirmDeleteWave}
        isMobile={isMobile}
      />

      {messageToDelete && (
        <DeleteConfirmModal
          isOpen={!!messageToDelete}
          onClose={() => setMessageToDelete(null)}
          waveTitle={`message from ${messageToDelete.sender_name}`}
          warning={null}
          {...(!isOwnPing(messageToDelete, currentUser?.id) ? {
            title: `Remove ${T.ping}`, confirmLabel: 'Remove',
            message: `Remove ${plainText(messageToDelete.sender_name || '')}'s ${T.ping}? It goes for everyone.`,
          } : {
            title: `Delete ${T.ping}`,
            message: `Delete your ${T.ping}? It goes for everyone.`,
          })}
          onConfirm={confirmDeleteMessage}
          isMobile={isMobile}
        />
      )}

      {showGifSearch && (
        <GifSearchModal
          isOpen={showGifSearch}
          onClose={() => setShowGifSearch(false)}
          onSelect={(gifUrl) => {
            const gifHtml = mediaEmbedHtml(gifUrl);
            if (composerRef.current) {
              composerRef.current.appendMessage(gifHtml);
            } else {
              setNewMessage(prev => prev + (prev.trim() ? ' ' : '') + gifHtml);
            }
            setShowGifSearch(false);
          }}
          fetchAPI={fetchAPI}
          isMobile={isMobile}
        />
      )}

      {showPlexBrowser && (
        <PlexBrowserModal
          waveId={wave.id}
          isOpen={showPlexBrowser}
          onClose={() => setShowPlexBrowser(false)}
          onSelect={(media) => {
            // Create embed URL and add to message
            const embedUrl = createPlexUrl({
              connectionId: media.connectionId,
              ratingKey: media.ratingKey,
              shareId: media.shareId,
              name: media.name,
              type: media.type,
              duration: media.duration,
              summary: media.summary,
            });
            if (composerRef.current) {
              composerRef.current.appendMessage(embedUrl);
            } else {
              setNewMessage(prev => prev + (prev.trim() ? ' ' : '') + embedUrl);
            }
            setShowPlexBrowser(false);
          }}
          fetchAPI={fetchAPI}
          isMobile={isMobile}
          connections={plexConnections}
        />
      )}

      {reportTarget && (
        <ReportModal
          isOpen={!!reportTarget}
          onClose={() => setReportTarget(null)}
          type={reportTarget.type}
          targetId={reportTarget.targetId}
          targetPreview={reportTarget.targetPreview}
          fetchAPI={fetchAPI}
          showToast={showToast}
          isMobile={isMobile}
        />
      )}

      {/* Tabletop role-playing (v2.158.0) */}
      {ttrpgModal === 'dice' && table && (
        <DiceTray table={table} isMobile={isMobile} onClose={() => setTtrpgModal(null)}
          onRoll={(roll) => handleSendMessage('', { roll })} />
      )}
      {ttrpgModal === 'settings' && (
        <TableSettingsModal waveId={wave.id} table={table} participants={participants} currentUserId={currentUser?.id}
          fetchAPI={fetchAPI} showToast={showToast} isMobile={isMobile} onClose={() => setTtrpgModal(null)} onSaved={loadTable} />
      )}
      {showRules && table && (
        <RulesPanel table={table} isMobile={isMobile} onClose={() => setShowRules(false)} />
      )}
      {tablePanel && table && waveData && (
        <TablePanel
          wave={sheetWave} table={table} currentUser={currentUser} fetchAPI={fetchAPI} e2ee={e2ee} isMobile={isMobile} showToast={showToast}
          names={Object.fromEntries((participants || []).map(p => [p.id, plainTextOf(p.name || p.handle || '')]))}
          request={tablePanel}
          onClose={() => setTablePanel(null)}
          onSheetRoll={({ expression, label, ref }) => handleSendMessage('', { roll: { expression, label, ...(ref ? { ref } : {}) } })}
          roll={({ expression, label, visibility, ref }) => handleSendMessage('', { roll: { expression, label, visibility, ref } })}
          rollQuiet={async ({ expression, visibility, ref }) => {
            try {
              const { roll } = await fetchAPI(`/waves/${encodeURIComponent(wave.id)}/rolls`, { method: 'POST', body: { expression, visibility, ...(ref ? { ref } : {}) } });
              rememberRoll(roll);
              return roll;
            } catch (err) { showToast(err.message || 'Could not roll', 'error'); return null; }
          }}
          notifyTurn={(userId) => fetchAPI(`/waves/${encodeURIComponent(wave.id)}/table/turn`, { method: 'POST', body: { userId } }).catch(() => {})}
          onShare={(text) => handleSendMessage(text)}
        />
      )}
      {ttrpgModal === 'log' && table && (
        <RollLogModal waveId={wave.id} participants={participants} fetchAPI={fetchAPI} isMobile={isMobile} onClose={() => setTtrpgModal(null)} />
      )}

      {showGoLive && (
        <GoLiveModal wave={wave} fetchAPI={fetchAPI} showToast={showToast} onClose={() => setShowGoLive(false)} />
      )}

      {showCallModal && (
      <React.Suspense fallback={null}>
      <CallModal
        isOpen={showCallModal}
        onClose={() => {
          // Auto-dock if connected, otherwise just close
          if (voiceCall.connectionState === 'connected' && !voiceCall.voiceChannel) {
            voiceCall.showDock();
          }
          setShowCallModal(false);
        }}
        wave={wave}
        voiceCall={voiceCall}
        user={currentUser}
        isMobile={isMobile}
      />
      </React.Suspense>
      )}

      <InviteToWaveModal
        isOpen={showInviteModal}
        onClose={() => setShowInviteModal(false)}
        wave={waveData}
        contacts={contacts}
        participants={participants}
        fetchAPI={fetchAPI}
        showToast={showToast}
        isMobile={isMobile}
        onParticipantsChange={() => loadWave(true)}
      />

      {showFederateModal && waveData && (
        <InviteFederatedModal
          isOpen={showFederateModal}
          onClose={() => setShowFederateModal(false)}
          wave={waveData}
          fetchAPI={fetchAPI}
          showToast={showToast}
          isMobile={isMobile}
        />
      )}

      {/* Full event detail from the upcoming-events banner (v2.71.0).
          v2.90.1 — editing and deleting now happen here too. This was
          originally "a read/RSVP surface", with changes deliberately kept in
          the calendar; in practice that meant noticing a wrong time on the
          event in front of you and having to go and find it somewhere else. */}
      {selectedEvent && (
        <EventDetailModal
          event={selectedEvent}
          onClose={() => setSelectedEvent(null)}
          fetchAPI={fetchAPI}
          showToast={showToast}
          currentUser={currentUser}
          onEdit={ev => { setEditEvent(ev); setSelectedEvent(null); setShowEventCreate(true); }}
          onDelete={handleDeleteEvent}
        />
      )}

      {/* Create an event without leaving the wave (v2.72.0). Scope and wave are
          already known here, where the calendar makes you pick both. */}
      {showEventCreate && (
        <EventCreateModal
          onClose={() => { setShowEventCreate(false); setEditEvent(null); }}
          fetchAPI={fetchAPI}
          showToast={showToast}
          currentUser={currentUser}
          editEvent={editEvent}
          waves={wave ? [{ id: wave.id, title: wave.title }] : []}
          // The locks apply to NEW events only: EventCreateModal prefers
          // editEvent.scope / editEvent.waveId over these, so editing a
          // server-wide event from inside a wave cannot silently re-scope it
          // to the wave.
          lockedScope="wave"
          lockedWaveId={wave?.id}
          onSaved={() => { setShowEventCreate(false); setEditEvent(null); setEventsReload(n => n + 1); loadWave(true); }}
        />
      )}
    </div>
  );
};

// ============ CONTACT REQUEST COMPONENTS ============
const ContactRequestsPanel = ({ requests, fetchAPI, showToast, onRequestsChange, onContactsChange, isMobile }) => {
  const [processing, setProcessing] = useState({});

  const handleAccept = async (requestId) => {
    setProcessing(prev => ({ ...prev, [requestId]: 'accept' }));
    try {
      await fetchAPI(`/contacts/requests/${requestId}/accept`, { method: 'POST' });
      showToast(SUCCESS.contactRequestAccepted, 'success');
      onRequestsChange();
      onContactsChange();
    } catch (err) {
      showToast(err.message || formatError('Failed to accept request'), 'error');
    }
    setProcessing(prev => ({ ...prev, [requestId]: null }));
  };

  const handleDecline = async (requestId) => {
    setProcessing(prev => ({ ...prev, [requestId]: 'decline' }));
    try {
      await fetchAPI(`/contacts/requests/${requestId}/decline`, { method: 'POST' });
      showToast('Contact request declined', 'info');
      onRequestsChange();
    } catch (err) {
      showToast(err.message || formatError('Failed to decline request'), 'error');
    }
    setProcessing(prev => ({ ...prev, [requestId]: null }));
  };

  if (requests.length === 0) return null;

  return (
    <div style={{
      marginBottom: '24px', padding: '16px',
      background: 'linear-gradient(135deg, var(--bg-surface), var(--bg-hover))',
      border: '1px solid var(--accent-teal)40',
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '16px' }}>
        <span style={{ color: 'var(--accent-teal)', fontSize: '1rem' }}>INCOMING REQUESTS</span>
        <span style={{
          background: 'var(--accent-teal)', color: '#000', fontSize: '0.65rem',
          padding: '2px 6px', borderRadius: '10px', fontWeight: 700,
        }}>{requests.length}</span>
      </div>
      {requests.map(request => (
        <div key={request.id} style={{
          padding: '12px', background: 'var(--bg-elevated)', border: '1px solid var(--border-subtle)',
          marginBottom: '8px', display: 'flex', justifyContent: 'space-between',
          alignItems: 'center', flexWrap: 'wrap', gap: '12px',
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flex: 1, minWidth: 0 }}>
            <Avatar letter={request.from_user?.avatar || request.from_user?.displayName?.[0] || '?'} color="var(--accent-teal)" size={isMobile ? 40 : 36} />
            <div style={{ minWidth: 0 }}>
              <div style={{ color: 'var(--text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {request.from_user?.displayName || 'Unknown'}
              </div>
              {request.message && (
                <div style={{ color: 'var(--text-dim)', fontSize: '0.8rem', marginTop: '4px', fontStyle: 'italic' }}>
                  "{request.message}"
                </div>
              )}
            </div>
          </div>
          <div style={{ display: 'flex', gap: '8px', flexShrink: 0 }}>
            <button
              onClick={() => handleAccept(request.id)}
              disabled={!!processing[request.id]}
              style={{
                padding: isMobile ? '10px 14px' : '6px 12px',
                minHeight: isMobile ? '44px' : 'auto',
                background: 'var(--accent-green)20', border: '1px solid var(--accent-green)',
                color: 'var(--accent-green)', cursor: processing[request.id] ? 'wait' : 'pointer',
                fontFamily: 'monospace', fontSize: '0.75rem',
                opacity: processing[request.id] ? 0.6 : 1,
              }}>
              {processing[request.id] === 'accept' ? '...' : 'ACCEPT'}
            </button>
            <button
              onClick={() => handleDecline(request.id)}
              disabled={!!processing[request.id]}
              style={{
                padding: isMobile ? '10px 14px' : '6px 12px',
                minHeight: isMobile ? '44px' : 'auto',
                background: 'transparent', border: '1px solid var(--accent-orange)50',
                color: 'var(--accent-orange)', cursor: processing[request.id] ? 'wait' : 'pointer',
                fontFamily: 'monospace', fontSize: '0.75rem',
                opacity: processing[request.id] ? 0.6 : 1,
              }}>
              {processing[request.id] === 'decline' ? '...' : 'DECLINE'}
            </button>
          </div>
        </div>
      ))}
    </div>
  );
};

const SentRequestsPanel = ({ requests, fetchAPI, showToast, onRequestsChange, isMobile }) => {
  const [cancelling, setCancelling] = useState({});
  const [expanded, setExpanded] = useState(false);

  const handleCancel = async (requestId) => {
    setCancelling(prev => ({ ...prev, [requestId]: true }));
    try {
      await fetchAPI(`/contacts/requests/${requestId}`, { method: 'DELETE' });
      showToast('Contact request cancelled', 'info');
      onRequestsChange();
    } catch (err) {
      showToast(err.message || formatError('Failed to cancel request'), 'error');
    }
    setCancelling(prev => ({ ...prev, [requestId]: false }));
  };

  if (requests.length === 0) return null;

  return (
    <div style={{
      marginBottom: '24px', padding: isMobile ? '16px' : '20px',
      background: 'linear-gradient(135deg, var(--bg-surface), var(--bg-hover))',
      border: '1px solid var(--accent-amber)40',
    }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <span style={{ color: 'var(--accent-amber)', fontSize: '0.8rem', fontWeight: 500 }}>PENDING SENT REQUESTS</span>
          <span style={{
            background: 'var(--accent-amber)', color: '#000', fontSize: '0.65rem',
            padding: '2px 6px', borderRadius: '10px', fontWeight: 700,
          }}>{requests.length}</span>
        </div>
        <button
          onClick={() => setExpanded(!expanded)}
          style={{
            padding: isMobile ? '8px 12px' : '6px 10px',
            background: expanded ? 'var(--accent-amber)20' : 'transparent',
            border: `1px solid ${expanded ? 'var(--accent-amber)' : 'var(--border-primary)'}`,
            color: expanded ? 'var(--accent-amber)' : 'var(--text-dim)',
            cursor: 'pointer',
            fontFamily: 'monospace',
            fontSize: '0.7rem',
          }}
        >
          {expanded ? '▼ HIDE' : '▶ SHOW'}
        </button>
      </div>
      {expanded && (
        <div style={{ marginTop: '12px' }}>
          {requests.map(request => (
            <div key={request.id} style={{
              padding: '12px', background: 'var(--bg-elevated)', border: '1px solid var(--border-subtle)',
              marginBottom: '8px', display: 'flex', justifyContent: 'space-between',
              alignItems: 'center', flexWrap: 'wrap', gap: '8px',
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flex: 1, minWidth: 0 }}>
                <Avatar letter={request.to_user?.avatar || request.to_user?.displayName?.[0] || '?'} color="var(--accent-amber)" size={isMobile ? 40 : 36} />
                <div style={{ minWidth: 0 }}>
                  <div style={{ color: 'var(--text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {request.to_user?.displayName || 'Unknown'}
                  </div>
                </div>
              </div>
              <button
                onClick={() => handleCancel(request.id)}
                disabled={cancelling[request.id]}
                style={{
                  padding: isMobile ? '10px 14px' : '6px 10px',
                  minHeight: isMobile ? '44px' : 'auto',
                  background: 'transparent', border: '1px solid var(--accent-orange)50',
                  color: 'var(--accent-orange)', cursor: cancelling[request.id] ? 'wait' : 'pointer',
                  fontFamily: 'monospace', fontSize: '0.7rem',
                  opacity: cancelling[request.id] ? 0.6 : 1,
                }}>
                {cancelling[request.id] ? '...' : 'CANCEL'}
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

const SendContactRequestModal = ({ isOpen, onClose, toUser, fetchAPI, showToast, onRequestSent, isMobile }) => {
  const [message, setMessage] = useState('');
  const [sending, setSending] = useState(false);

  if (!isOpen || !toUser) return null;

  const handleSend = async () => {
    setSending(true);
    try {
      await fetchAPI('/contacts/request', {
        method: 'POST',
        body: { toUserId: toUser.id, message: message.trim() || undefined }
      });
      showToast(`Contact request sent to ${toUser.displayName || toUser.handle}`, 'success');
      onRequestSent();
      setMessage('');
      onClose();
    } catch (err) {
      showToast(err.message || formatError('Failed to send request'), 'error');
    }
    setSending(false);
  };

  return (
    <div style={{
      position: 'fixed', top: 0, left: 0, right: 0, bottom: 0,
      background: 'rgba(0,0,0,0.8)', display: 'flex',
      alignItems: 'center', justifyContent: 'center', zIndex: 1000,
      padding: isMobile ? '16px' : '0',
    }} onClick={onClose}>
      <div style={{
        background: 'linear-gradient(135deg, var(--bg-surface), var(--bg-hover))',
        border: '1px solid var(--accent-teal)', padding: isMobile ? '20px' : '24px',
        width: '100%', maxWidth: '400px',
      }} onClick={e => e.stopPropagation()}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '20px' }}>
          <GlowText color="var(--accent-teal)" size="1rem">SEND CONTACT REQUEST</GlowText>
          <button onClick={onClose} style={{
            background: 'transparent', border: 'none', color: 'var(--text-muted)',
            cursor: 'pointer', fontSize: '1.2rem', padding: '4px',
          }}>×</button>
        </div>

        <div style={{
          padding: '12px', background: 'var(--bg-elevated)', border: '1px solid var(--border-subtle)',
          marginBottom: '16px', display: 'flex', alignItems: 'center', gap: '12px',
        }}>
          <Avatar letter={toUser.avatar || toUser.displayName?.[0] || '?'} color="var(--accent-teal)" size={44} />
          <div>
            <div style={{ color: 'var(--text-primary)' }}>{toUser.displayName}</div>
          </div>
        </div>

        <div style={{ marginBottom: '16px' }}>
          <label style={{ color: 'var(--text-dim)', fontSize: '0.75rem', display: 'block', marginBottom: '6px' }}>
            Message (optional)
          </label>
          <textarea
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            placeholder="Add a message to your request..."
            maxLength={200}
            style={{
              width: '100%', padding: '12px', boxSizing: 'border-box',
              background: 'var(--bg-elevated)', border: '1px solid var(--border-subtle)',
              color: 'var(--text-primary)', fontFamily: 'inherit', resize: 'vertical',
              minHeight: '80px',
            }}
          />
          <div style={{ color: 'var(--text-muted)', fontSize: '0.65rem', textAlign: 'right', marginTop: '4px' }}>
            {message.length}/200
          </div>
        </div>

        <div style={{ display: 'flex', gap: '12px', justifyContent: 'flex-end' }}>
          <button onClick={onClose} style={{
            padding: isMobile ? '12px 20px' : '10px 16px',
            minHeight: isMobile ? '44px' : 'auto',
            background: 'transparent', border: '1px solid var(--border-primary)',
            color: 'var(--text-dim)', cursor: 'pointer', fontFamily: 'monospace',
          }}>CANCEL</button>
          <button onClick={handleSend} disabled={sending} style={{
            padding: isMobile ? '12px 20px' : '10px 16px',
            minHeight: isMobile ? '44px' : 'auto',
            background: 'var(--accent-teal)20', border: '1px solid var(--accent-teal)',
            color: 'var(--accent-teal)', cursor: sending ? 'wait' : 'pointer',
            fontFamily: 'monospace', opacity: sending ? 0.6 : 1,
          }}>{sending ? 'SENDING...' : 'SEND REQUEST'}</button>
        </div>
      </div>
    </div>
  );
};

// ============ GROUP INVITATIONS PANEL ============
const GroupInvitationsPanel = ({ invitations, fetchAPI, showToast, onInvitationsChange, onGroupsChange, isMobile }) => {
  const [processing, setProcessing] = useState({});

  const handleAccept = async (invitationId) => {
    setProcessing(prev => ({ ...prev, [invitationId]: 'accept' }));
    try {
      await fetchAPI(`/groups/invitations/${invitationId}/accept`, { method: 'POST' });
      showToast(SUCCESS.joined, 'success');
      onInvitationsChange();
      onGroupsChange();
    } catch (err) {
      showToast(err.message || formatError('Failed to accept invitation'), 'error');
    }
    setProcessing(prev => ({ ...prev, [invitationId]: null }));
  };

  const handleDecline = async (invitationId) => {
    setProcessing(prev => ({ ...prev, [invitationId]: 'decline' }));
    try {
      await fetchAPI(`/groups/invitations/${invitationId}/decline`, { method: 'POST' });
      showToast(`${T.Crew} invitation declined`, 'info');
      onInvitationsChange();
    } catch (err) {
      showToast(err.message || formatError('Failed to decline invitation'), 'error');
    }
    setProcessing(prev => ({ ...prev, [invitationId]: null }));
  };

  if (invitations.length === 0) return null;

  return (
    <div style={{
      marginBottom: '16px', padding: '16px',
      background: 'linear-gradient(135deg, var(--bg-surface), var(--bg-hover))',
      border: '1px solid var(--accent-amber)40',
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '16px' }}>
        <span style={{ color: 'var(--accent-amber)', fontSize: '0.9rem' }}>GROUP INVITATIONS</span>
        <span style={{
          background: 'var(--accent-amber)', color: '#000', fontSize: '0.65rem',
          padding: '2px 6px', borderRadius: '10px', fontWeight: 700,
        }}>{invitations.length}</span>
      </div>
      {invitations.map(invitation => (
        <div key={invitation.id} style={{
          padding: '12px', background: 'var(--bg-elevated)', border: '1px solid var(--border-subtle)',
          marginBottom: '8px',
        }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '12px' }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ color: 'var(--accent-amber)', fontSize: '0.95rem', marginBottom: '4px' }}>
                {invitation.group?.name || `Unknown ${T.Crew}`}
              </div>
              <div style={{ color: 'var(--text-dim)', fontSize: '0.75rem' }}>
                Invited by {invitation.invited_by_user?.displayName || 'Someone'}
              </div>
              {invitation.message && (
                <div style={{ color: 'var(--text-dim)', fontSize: '0.8rem', marginTop: '6px', fontStyle: 'italic' }}>
                  "{invitation.message}"
                </div>
              )}
            </div>
            <div style={{ display: 'flex', gap: '8px', flexShrink: 0 }}>
              <button
                onClick={() => handleAccept(invitation.id)}
                disabled={!!processing[invitation.id]}
                style={{
                  padding: isMobile ? '10px 14px' : '6px 12px',
                  minHeight: isMobile ? '44px' : 'auto',
                  background: 'var(--accent-green)20', border: '1px solid var(--accent-green)',
                  color: 'var(--accent-green)', cursor: processing[invitation.id] ? 'wait' : 'pointer',
                  fontFamily: 'monospace', fontSize: '0.75rem',
                  opacity: processing[invitation.id] ? 0.6 : 1,
                }}>
                {processing[invitation.id] === 'accept' ? '...' : 'JOIN'}
              </button>
              <button
                onClick={() => handleDecline(invitation.id)}
                disabled={!!processing[invitation.id]}
                style={{
                  padding: isMobile ? '10px 14px' : '6px 12px',
                  minHeight: isMobile ? '44px' : 'auto',
                  background: 'transparent', border: '1px solid var(--accent-orange)50',
                  color: 'var(--accent-orange)', cursor: processing[invitation.id] ? 'wait' : 'pointer',
                  fontFamily: 'monospace', fontSize: '0.75rem',
                  opacity: processing[invitation.id] ? 0.6 : 1,
                }}>
                {processing[invitation.id] === 'decline' ? '...' : 'DECLINE'}
              </button>
            </div>
          </div>
        </div>
      ))}
    </div>
  );
};

// ============ INVITE TO GROUP MODAL ============
const InviteToGroupModal = ({ isOpen, onClose, group, contacts, fetchAPI, showToast, isMobile }) => {
  const [selectedContacts, setSelectedContacts] = useState([]);
  const [message, setMessage] = useState('');
  const [sending, setSending] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');

  if (!isOpen || !group) return null;

  // Filter contacts that aren't already group members
  const availableContacts = contacts.filter(c => {
    // Check if contact matches search
    const matchesSearch = !searchQuery ||
      c.name?.toLowerCase().includes(searchQuery.toLowerCase()) ||
      c.handle?.toLowerCase().includes(searchQuery.toLowerCase());
    return matchesSearch;
  });

  const toggleContact = (contactId) => {
    setSelectedContacts(prev =>
      prev.includes(contactId)
        ? prev.filter(id => id !== contactId)
        : [...prev, contactId]
    );
  };

  const handleSendInvites = async () => {
    if (selectedContacts.length === 0) return;
    setSending(true);
    try {
      const result = await fetchAPI(`/groups/${group.id}/invite`, {
        method: 'POST',
        body: { userIds: selectedContacts, message: message.trim() || undefined }
      });
      const successCount = result.invitations?.length || 0;
      const errorCount = result.errors?.length || 0;
      if (successCount > 0) {
        showToast(`Sent ${successCount} invitation${successCount > 1 ? 's' : ''}`, 'success');
      }
      if (errorCount > 0) {
        showToast(`${errorCount} invitation${errorCount > 1 ? 's' : ''} failed`, 'error');
      }
      setSelectedContacts([]);
      setMessage('');
      setSearchQuery('');
      onClose();
    } catch (err) {
      showToast(err.message || formatError('Failed to send invitations'), 'error');
    }
    setSending(false);
  };

  return (
    <div style={{
      position: 'fixed', top: 0, left: 0, right: 0, bottom: 0,
      background: 'rgba(0,0,0,0.85)', display: 'flex',
      alignItems: 'center', justifyContent: 'center', zIndex: 1000,
      padding: isMobile ? '16px' : '0',
    }} onClick={onClose}>
      <div style={{
        background: 'linear-gradient(135deg, var(--bg-surface), var(--bg-hover))',
        border: '2px solid var(--accent-amber)40', padding: isMobile ? '20px' : '24px',
        width: '100%', maxWidth: '450px', maxHeight: '80vh', display: 'flex', flexDirection: 'column',
      }} onClick={e => e.stopPropagation()}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
          <GlowText color="var(--accent-amber)" size="1rem">INVITE TO {group.name?.toUpperCase()}</GlowText>
          <button onClick={onClose} style={{
            background: 'transparent', border: 'none', color: 'var(--text-muted)',
            cursor: 'pointer', fontSize: '1.2rem', padding: '4px',
          }}>×</button>
        </div>

        <input
          type="text"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder="Search contacts..."
          style={{
            width: '100%', padding: '10px', boxSizing: 'border-box', marginBottom: '12px',
            background: 'var(--bg-elevated)', border: '1px solid var(--border-subtle)', color: 'var(--text-primary)', fontFamily: 'inherit',
          }}
        />

        <div style={{
          flex: 1, overflowY: 'auto', marginBottom: '16px',
          border: '1px solid var(--border-subtle)', background: 'var(--bg-elevated)',
          maxHeight: '250px', minHeight: '150px',
        }}>
          {availableContacts.length === 0 ? (
            <div style={{ padding: '20px', textAlign: 'center', color: 'var(--text-muted)' }}>
              {contacts.length === 0 ? 'No contacts to invite' : 'No matching contacts'}
            </div>
          ) : availableContacts.map(contact => {
            const isSelected = selectedContacts.includes(contact.id);
            return (
              <div
                key={contact.id}
                onClick={() => toggleContact(contact.id)}
                style={{
                  padding: '10px 12px', cursor: 'pointer',
                  background: isSelected ? 'var(--accent-amber)15' : 'transparent',
                  borderBottom: '1px solid var(--bg-hover)',
                  display: 'flex', alignItems: 'center', gap: '12px',
                }}>
                <div style={{
                  width: '20px', height: '20px', border: `2px solid ${isSelected ? 'var(--accent-amber)' : 'var(--border-primary)'}`,
                  background: isSelected ? 'var(--accent-amber)' : 'transparent',
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  color: '#000', fontSize: '0.8rem', fontWeight: 'bold',
                }}>
                  {isSelected && '✓'}
                </div>
                <Avatar letter={contact.avatar || contact.name?.[0] || '?'} color={isSelected ? 'var(--accent-amber)' : 'var(--text-dim)'} size={32} />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ color: 'var(--text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {contact.name}
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        <div style={{ marginBottom: '16px' }}>
          <label style={{ color: 'var(--text-dim)', fontSize: '0.75rem', display: 'block', marginBottom: '6px' }}>
            Message (optional)
          </label>
          <input
            type="text"
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            placeholder="Add a message to your invitation..."
            maxLength={200}
            style={{
              width: '100%', padding: '10px', boxSizing: 'border-box',
              background: 'var(--bg-elevated)', border: '1px solid var(--border-subtle)',
              color: 'var(--text-primary)', fontFamily: 'inherit',
            }}
          />
        </div>

        <div style={{ display: 'flex', gap: '12px', justifyContent: 'space-between', alignItems: 'center' }}>
          <span style={{ color: 'var(--text-dim)', fontSize: '0.75rem' }}>
            {selectedContacts.length} selected
          </span>
          <div style={{ display: 'flex', gap: '12px' }}>
            <button onClick={onClose} style={{
              padding: isMobile ? '12px 20px' : '10px 16px',
              minHeight: isMobile ? '44px' : 'auto',
              background: 'transparent', border: '1px solid var(--border-primary)',
              color: 'var(--text-dim)', cursor: 'pointer', fontFamily: 'monospace',
            }}>CANCEL</button>
            <button
              onClick={handleSendInvites}
              disabled={sending || selectedContacts.length === 0}
              style={{
                padding: isMobile ? '12px 20px' : '10px 16px',
                minHeight: isMobile ? '44px' : 'auto',
                background: selectedContacts.length > 0 ? 'var(--accent-amber)20' : 'transparent',
                border: `1px solid ${selectedContacts.length > 0 ? 'var(--accent-amber)' : 'var(--border-primary)'}`,
                color: selectedContacts.length > 0 ? 'var(--accent-amber)' : 'var(--text-muted)',
                cursor: sending || selectedContacts.length === 0 ? 'not-allowed' : 'pointer',
                fontFamily: 'monospace', opacity: sending ? 0.6 : 1,
              }}>
              {sending ? 'SENDING...' : 'SEND INVITES'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};


export default WaveView;
