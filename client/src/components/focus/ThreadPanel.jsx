import React, { useState, useEffect, useRef, useCallback } from 'react';
import { useE2EE } from '../../../e2ee-context.jsx';
import { SUCCESS, formatError, CONFIRM_DIALOG } from '../../../messages.js';
import { waveAudience, THREAD_DEPTH_LIMIT } from '../../config/constants.js';
import { Avatar } from '../ui/SimpleComponents.jsx';
import { uploadFile, deliverUpload, registerUploadTarget } from '../../utils/uploads.js';
import { registerAttachments } from '../../utils/attachments.js';
import { mediaEmbedHtml } from '../../utils/embed.js';
import Message from '../messages/Message.jsx';
import MessageComposer from '../compose/MessageComposer.jsx';
import { T } from '../../config/terminology.js';
import { lazyComponent } from '../../utils/lazyComponent.jsx';
import { sealPing, pingSeal } from '../../utils/sealPing.js';
import { authorNodeOf, inPeopleList, sameAuthor } from '../../utils/people.js';

// Loaded when the GIF picker first opens (v2.107.0).
const GifSearchModal = lazyComponent(() => import('../search/GifSearchModal.jsx'));

const ThreadPanel = ({
  wave,
  rootMessage,
  onClose,
  fetchAPI,
  showToast,
  currentUser,
  isMobile,
  sendWSMessage,
  typingUsers,
  reloadTrigger,
  onShowProfile,
  blockedUsers,
  mutedUsers,
  contacts = [],
  participants = [],
  onWaveUpdate,
  moveSource,
  onStartMove,
  onCompleteMove,
  canRemovePings = false,
}) => {
  const e2ee = useE2EE();
  // Whether the wave is encrypted, from the server (v2.143.0). The `wave` this
  // view is handed is the open tab, which carries only id, title and privacy,
  // so `wave.encrypted` was undefined here and replies went out as plain text.
  const [waveEncrypted, setWaveEncrypted] = useState(null);
  const sealTarget = { id: wave?.id, encrypted: waveEncrypted ?? wave?.encrypted };

  const [replyingTo, setReplyingTo] = useState(null);
  const [collapsed, setCollapsed] = useState({});
  const [editingMessageId, setEditingMessageId] = useState(null);
  const [editContent, setEditContent] = useState('');
  const [liveRoot, setLiveRoot] = useState(rootMessage);
  const [uploading, setUploading] = useState(false);
  const [showGifSearch, setShowGifSearch] = useState(false);
  const [useOverlay, setUseOverlay] = useState(false);
  const messagesRef = useRef(null);
  const composerRef = useRef(null);
  const lastTypingSentRef = useRef(null);
  const panelRef = useRef(null);

  // Auto-focus composer when thread opens (desktop only — avoids mobile keyboard popup)
  useEffect(() => {
    if (!isMobile) {
      setTimeout(() => {
        composerRef.current?.focus();
      }, 100);
    }
  }, []);

  // Update liveRoot when rootMessage prop changes
  useEffect(() => {
    setLiveRoot(rootMessage);
  }, [rootMessage?.id]);

  // Desktop: switch to overlay when wave view would be < 40% of container
  useEffect(() => {
    if (isMobile) return;
    const panel = panelRef.current;
    if (!panel) return;
    const container = panel.parentElement;
    if (!container) return;

    const observer = new ResizeObserver(([entry]) => {
      const containerWidth = entry.contentRect.width;
      // Panel is 400px; if wave view gets < 40% of container, overlay instead
      const waveViewWidth = containerWidth - 400;
      setUseOverlay(waveViewWidth < containerWidth * 0.4);
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, [isMobile]);

  // E2EE: Decrypt a ping tree recursively
  const decryptPingTree = useCallback(async (node, waveId) => {
    if (!e2ee.isUnlocked) return node;

    let decryptedNode = node;
    if (node.encrypted && node.nonce) {
      try {
        const plaintext = await e2ee.decryptPing(
          node.content,
          node.nonce,
          waveId,
          node.keyVersion,
          pingSeal(node)
        );
        decryptedNode = { ...node, content: plaintext, _decrypted: true };
      } catch (err) {
        console.error('Failed to decrypt ping in thread panel:', node.id, err);
        decryptedNode = { ...node, content: '[Unable to decrypt]', _decryptError: true };
      }
    }

    if (decryptedNode.children && decryptedNode.children.length > 0) {
      decryptedNode.children = await Promise.all(
        decryptedNode.children.map(child => decryptPingTree(child, waveId))
      );
    }

    return decryptedNode;
  }, [e2ee]);

  // Fetch fresh data for the root message
  const fetchFreshData = useCallback(async () => {
    if (!wave?.id || !rootMessage?.id) return;
    try {
      const data = await fetchAPI(`/waves/${wave.id}`);
      setWaveEncrypted(!!data.encrypted);
      if (data.messages) {
        const findPing = (messages, targetId) => {
          for (const msg of messages) {
            if (msg.id === targetId) return msg;
            if (msg.children) {
              const found = findPing(msg.children, targetId);
              if (found) return found;
            }
          }
          return null;
        };
        let updated = findPing(data.messages, rootMessage.id);

        if (updated && data.encrypted && e2ee.isUnlocked) {
          updated = await decryptPingTree(updated, wave.id);
        }

        if (updated) {
          setLiveRoot(updated);
        }
      }
    } catch (err) {
      console.error('Failed to refresh thread panel:', err);
    }
  }, [wave?.id, rootMessage?.id, fetchAPI, e2ee, decryptPingTree]);

  // Track if user is at bottom before reload, so we can auto-scroll after
  const wasAtBottomRef = useRef(true);

  // Refresh when reloadTrigger changes
  // Load on open too (v2.143.0): until something triggered a reload this
  // showed only what it was handed, which carries no replies, and never
  // learned whether the wave is encrypted.
  useEffect(() => {
    fetchFreshData();
  }, [wave?.id, rootMessage?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (reloadTrigger > 0) {
      const container = messagesRef.current;
      if (container) {
        wasAtBottomRef.current = container.scrollHeight - container.scrollTop <= container.clientHeight + 100;
      }
      fetchFreshData();
    }
  }, [reloadTrigger, fetchFreshData]);

  // Auto-scroll to bottom when liveRoot updates and user was at bottom
  useEffect(() => {
    if (wasAtBottomRef.current && messagesRef.current) {
      setTimeout(() => {
        if (messagesRef.current) {
          messagesRef.current.scrollTop = messagesRef.current.scrollHeight;
        }
      }, 50);
    }
  }, [liveRoot]);

  const focusedRoot = liveRoot || rootMessage;
  const config = waveAudience(wave);

  // Filter out blocked/muted users
  const isBlocked = (msg) => inPeopleList(blockedUsers, 'blockedUserId', msg.author_id, authorNodeOf(msg));
  const isMuted = (msg) => inPeopleList(mutedUsers, 'mutedUserId', msg.author_id, authorNodeOf(msg));

  const filterPings = (msgs) => {
    return msgs.filter(msg => {
      if (isBlocked(msg) || isMuted(msg)) return false;
      if (msg.children) {
        msg.children = filterPings(msg.children);
      }
      return true;
    });
  };

  // Typing indicator
  const sendTypingIndicator = () => {
    const now = Date.now();
    if (!lastTypingSentRef.current || now - lastTypingSentRef.current > 3000) {
      sendWSMessage?.({
        type: 'typing',
        waveId: wave?.id,
        userId: currentUser?.id,
        userName: currentUser?.displayName || currentUser?.handle
      });
      lastTypingSentRef.current = now;
    }
  };

  const handleReply = (message) => {
    setReplyingTo(message);
    setTimeout(() => {
      composerRef.current?.focus();
    }, 0);
  };

  const handleSend = async (content) => {
    if (!content?.trim() || !wave?.id) return;

    try {
      // Determine parent: if replying to something, use that; otherwise reply to root
      let parentId = replyingTo?.id || focusedRoot?.id;

      // Enforce depth 2 max: if target is at depth 1 within thread, replies go to it
      // If target is at depth 2+, re-parent to its depth-1 ancestor
      if (replyingTo && replyingTo._threadDepth >= THREAD_DEPTH_LIMIT) {
        // Find the depth-1 ancestor
        parentId = replyingTo._threadParentId || focusedRoot?.id;
      }

      // v2.143.0 [SECURITY]: encrypted in an encrypted wave. Sent as typed
      // until now, so thread replies were stored as plain text.
      const sealed = await sealPing(e2ee, sealTarget, content);
      await fetchAPI('/pings', {
        method: 'POST',
        body: { wave_id: wave.id, parent_id: parentId, ...sealed, isThreadReply: true }
      });
      // See WaveView: the client is the only party that can attribute an
      // attachment in an encrypted wave to its conversation.
      registerAttachments(content, wave.id);
      setReplyingTo(null);
      showToast(SUCCESS.pingSent, 'success');
      wasAtBottomRef.current = true; // Always scroll to bottom after own send
      fetchFreshData();
    } catch (err) {
      showToast(err.message || formatError('Failed to send'), 'error');
    }
  };

  // Finished uploads come back to this message box, even if the person
  // browsed elsewhere meanwhile (v2.111.0).
  const uploadSurface = `thread:${rootMessage?.id}`;
  useEffect(() => registerUploadTarget(wave?.id, uploadSurface, (text, item) => {
    if (!composerRef.current) return false; // not on screen yet: offered again shortly
    composerRef.current.appendMessage(text);
    composerRef.current?.focus();
    const what = item.kind === 'picture' ? 'Picture' : 'File';
    showToast(item.deferred ? `${what} finished uploading — it's in the message box, ready to send` : (item.kind === 'picture' ? 'Image uploaded' : 'File attached'), 'success');
  }), [wave?.id, uploadSurface]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleImageUpload = async (file) => {
    if (!file) return;
    const allowedTypes = ['image/jpeg', 'image/jpg', 'image/png', 'image/gif', 'image/webp'];
    if (!allowedTypes.includes(file.type)) {
      showToast('Invalid file type. Allowed: jpg, png, gif, webp', 'error');
      return;
    }
    if (file.size > 10 * 1024 * 1024) {
      showToast('File too large. Maximum size is 10MB', 'error');
      return;
    }
    setUploading(true);
    try {
      const formData = new FormData();
      formData.append('image', file);
      if (wave?.id) formData.append('waveId', wave.id);
      const data = await uploadFile('/uploads', formData, { label: file.name || 'Picture', size: file.size });
      deliverUpload({ waveId: wave.id, surface: uploadSurface, text: data.url, kind: 'picture', label: file.name, waveTitle: wave.title });
    } catch (err) {
      if (!err.cancelled) showToast(err.message || formatError('Failed to upload image'), 'error');
    } finally {
      setUploading(false);
    }
  };

  const handleFileUpload = async (file) => {
    if (!file) return;
    const imageTypes = ['image/jpeg', 'image/jpg', 'image/png', 'image/gif', 'image/webp'];
    if (imageTypes.includes(file.type)) { handleImageUpload(file); return; }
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
      const marker = `[file:${data.filename}:${data.size}]${data.url}`;
      deliverUpload({ waveId: wave.id, surface: uploadSurface, text: marker, kind: 'file', label: file.name, waveTitle: wave.title });
    } catch (err) {
      if (!err.cancelled) showToast(err.message || 'Failed to upload file', 'error');
    } finally {
      setUploading(false);
    }
  };

  const handleReaction = async (messageId, emoji) => {
    const scrollTop = messagesRef.current?.scrollTop;
    try {
      await fetchAPI(`/pings/${encodeURIComponent(messageId)}/react`, {
        method: 'POST',
        body: { emoji }
      });
      await fetchFreshData();
      if (messagesRef.current && scrollTop !== undefined) {
        messagesRef.current.scrollTop = scrollTop;
      }
    } catch (err) {
      showToast(formatError('Failed to react'), 'error');
    }
  };

  const handleMessageClick = async (messageId) => {
    try {
      await fetchAPI(`/pings/${encodeURIComponent(messageId)}/read`, { method: 'POST' });
      await fetchFreshData();
      onWaveUpdate?.();
    } catch (err) {
      console.error('Failed to mark ping as read:', err);
    }
  };

  const handleDeleteMessage = async (message) => {
    if (!confirm(CONFIRM_DIALOG.deleteMessage)) return;
    try {
      await fetchAPI(`/pings/${encodeURIComponent(message.id)}`, { method: 'DELETE' });
      showToast(SUCCESS.messageDeleted, 'success');
    } catch (err) {
      showToast(err.message || formatError('Failed to delete'), 'error');
    }
  };

  const handleStartEdit = (message) => {
    setEditingMessageId(message.id);
    setEditContent(message.content?.replace(/<[^>]*>/g, '') || '');
  };

  const handleSaveEdit = async (messageId) => {
    try {
      await fetchAPI(`/pings/${encodeURIComponent(messageId)}`, {
        method: 'PUT',
        body: await sealPing(e2ee, sealTarget, editContent)  // v2.143.0, as above
      });
      setEditingMessageId(null);
      setEditContent('');
      showToast(SUCCESS.messageUpdated, 'success');
    } catch (err) {
      showToast(err.message || formatError('Failed to update'), 'error');
    }
  };

  const handleCancelEdit = () => {
    setEditingMessageId(null);
    setEditContent('');
  };

  const toggleThreadCollapse = (messageId) => {
    setCollapsed(prev => ({ ...prev, [messageId]: !prev[messageId] }));
  };

  if (!focusedRoot) return null;

  // Annotate children with thread depth info for depth limiting
  const annotateDepth = (node, depth = 0) => {
    const annotated = { ...node, _threadDepth: depth, _threadParentId: depth > 0 ? focusedRoot.id : null };
    if (node.children) {
      annotated.children = node.children.map(child => {
        const childAnnotated = annotateDepth(child, depth + 1);
        // At depth 1, track the parent so depth-2 replies can re-parent
        if (depth === 0) {
          childAnnotated._threadParentId = child.id;
        } else {
          childAnnotated._threadParentId = node._threadParentId || node.id;
        }
        return childAnnotated;
      });
    }
    return annotated;
  };

  const annotatedRoot = annotateDepth(focusedRoot);
  const threadReplies = annotatedRoot.children ? filterPings([...annotatedRoot.children]) : [];
  const replyCount = focusedRoot.reply_count || focusedRoot.children?.length || 0;

  // Get parent message content preview
  const parentPreview = focusedRoot.content?.replace(/<[^>]*>/g, '').substring(0, 120) || '';
  const parentAuthor = focusedRoot.user_display_name || focusedRoot.sender_name || 'Unknown';

  // Desktop: side panel (or overlay when narrow). Mobile: fills content area (like FocusView).
  const panelStyle = isMobile
    ? {
        flex: 1,
        display: 'flex', flexDirection: 'column',
        background: 'var(--bg-base)',
        minHeight: 0, overflow: 'hidden',
      }
    : useOverlay
    ? {
        position: 'absolute', top: 0, right: 0, bottom: 0, zIndex: 40,
        width: '100%',
        display: 'flex', flexDirection: 'column',
        borderLeft: `2px solid ${config.color}40`,
        background: 'var(--bg-base)',
      }
    : {
        width: '400px', flexShrink: 0,
        display: 'flex', flexDirection: 'column',
        borderLeft: `2px solid ${config.color}40`,
        background: 'var(--bg-base)',
        minHeight: 0, overflow: 'hidden',
      };

  return (
    <div ref={panelRef} style={panelStyle}>
      {/* Header */}
      <div style={{
        padding: isMobile ? '12px 16px' : '10px 14px',
        background: 'linear-gradient(135deg, var(--bg-surface), var(--bg-hover))',
        borderBottom: `2px solid ${config.color}40`,
        display: 'flex',
        alignItems: 'center',
        gap: '10px',
        flexShrink: 0,
      }}>
        <button
          onClick={onClose}
          style={{
            padding: isMobile ? '8px 12px' : '6px 10px',
            minHeight: isMobile ? '44px' : 'auto',
            background: 'transparent',
            border: '1px solid var(--border-primary)',
            color: 'var(--text-dim)',
            cursor: 'pointer',
            fontFamily: 'monospace',
            fontSize: isMobile ? '0.85rem' : '0.75rem',
          }}
        >
          {isMobile ? '← BACK' : '✕'}
        </button>
        <div style={{ flex: 1 }}>
          <div style={{
            color: 'var(--accent-teal)',
            fontSize: isMobile ? '0.85rem' : '0.8rem',
            fontWeight: 600,
            fontFamily: 'monospace',
          }}>
            {T.THREAD}
          </div>
          <div style={{
            color: 'var(--text-muted)',
            fontSize: '0.7rem',
            fontFamily: 'monospace',
          }}>
            {replyCount} {replyCount === 1 ? 'reply' : 'replies'}
          </div>
        </div>
      </div>

      {/* Parent message context */}
      <div style={{
        padding: isMobile ? '12px 16px' : '10px 14px',
        background: 'var(--accent-teal)08',
        borderBottom: '1px solid var(--accent-teal)20',
        flexShrink: 0,
      }}>
        <div style={{
          display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '4px',
        }}>
          <Avatar user={focusedRoot} size={isMobile ? '24px' : '20px'} />
          <span style={{
            color: 'var(--accent-teal)',
            fontSize: '0.8rem',
            fontWeight: 600,
          }}>
            {parentAuthor}
          </span>
        </div>
        <div style={{
          color: 'var(--text-dim)',
          fontSize: '0.75rem',
          lineHeight: 1.4,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          display: '-webkit-box',
          WebkitLineClamp: 3,
          WebkitBoxOrient: 'vertical',
        }}>
          {parentPreview}
        </div>
      </div>

      {/* Thread replies */}
      <div
        ref={messagesRef}
        style={{
          flex: 1,
          overflowY: 'auto',
          padding: isMobile ? '12px' : '12px 14px',
        }}
      >
        {threadReplies.length === 0 ? (
          <div style={{
            textAlign: 'center', padding: '24px',
            color: 'var(--text-muted)', fontSize: '0.8rem',
            fontFamily: 'monospace',
          }}>
            No replies yet
          </div>
        ) : (
          threadReplies.map((msg, i) => {
            const prev = threadReplies[i - 1];
            const isFirstInGroup = !prev ||
              !sameAuthor(prev, msg) ||
              (new Date(msg.created_at) - new Date(prev.created_at)) > 5 * 60 * 1000;
            return (<Message
              key={msg.id}
              message={msg}
              isFirstInGroup={isFirstInGroup}
              depth={0}
              onReply={handleReply}
              onDelete={handleDeleteMessage}
              onEdit={handleStartEdit}
              onSaveEdit={handleSaveEdit}
              onCancelEdit={handleCancelEdit}
              editingMessageId={editingMessageId}
              editContent={editContent}
              setEditContent={setEditContent}
              currentUserId={currentUser?.id}
              highlightId={replyingTo?.id}
              collapsed={collapsed}
              onToggleCollapse={toggleThreadCollapse}
              isMobile={isMobile}
              onReact={handleReaction}
              onMessageClick={handleMessageClick}
              participants={participants}
              contacts={contacts}
              onShowProfile={onShowProfile}
              isInThreadPanel
              canRemovePings={canRemovePings}
              wave={wave}
              currentWaveId={wave?.id}
              fetchAPI={fetchAPI}
              currentUser={currentUser} moveSource={moveSource} onStartMove={onStartMove} onCompleteMove={onCompleteMove}
            />
            );
          })
        )}
      </div>

      {/* Typing indicator */}
      {typingUsers && Object.keys(typingUsers).length > 0 && (
        <div style={{
          padding: isMobile ? '8px 12px' : '6px 14px',
          color: 'var(--text-dim)',
          fontSize: isMobile ? '0.85rem' : '0.75rem',
          fontStyle: 'italic',
          borderTop: '1px solid var(--bg-hover)',
          background: 'var(--bg-elevated)',
        }}>
          {Object.values(typingUsers).map(u => u.name).join(', ')} {Object.keys(typingUsers).length === 1 ? 'is' : 'are'} typing...
        </div>
      )}

      {/* Composer */}
      <div style={{
        borderTop: '1px solid var(--border-subtle)',
        background: 'var(--bg-elevated)',
        padding: isMobile ? '12px' : '10px 14px',
        flexShrink: 0,
      }}>
        <MessageComposer
          ref={composerRef}
          participants={participants}
          contacts={contacts}
          currentUser={currentUser}
          isMobile={isMobile}
          onSend={handleSend}
          onTyping={sendTypingIndicator}
          placeholder={replyingTo ? `Reply to ${replyingTo.sender_name || replyingTo.user_display_name}...` : 'Reply in thread...'}
          replyingTo={replyingTo}
          onCancelReply={() => setReplyingTo(null)}
          uploading={uploading}
          onGifClick={() => setShowGifSearch(true)}
          onImageUpload={(file) => handleImageUpload(file)}
          onFileUpload={(file) => handleFileUpload(file)}
          onCameraClick={null}
          showMoreMenu={false}
          compact
        />
      </div>

      {showGifSearch && (
        <GifSearchModal
          isOpen={showGifSearch}
          onClose={() => setShowGifSearch(false)}
          onSelect={(gifUrl) => {
            const gifHtml = mediaEmbedHtml(gifUrl);
            composerRef.current?.appendMessage(gifHtml);
            setShowGifSearch(false);
          }}
          fetchAPI={fetchAPI}
          isMobile={isMobile}
        />
      )}
    </div>
  );
};

export default ThreadPanel;
