import React, { useState, useEffect, useRef } from 'react';
import { PRIVACY_LEVELS, THREAD_DEPTH_LIMIT, canAccess, BASE_URL } from '../../config/constants.js';
import { useSwipeActions } from '../../hooks/useSwipeActions.js';
import { useLongPress } from '../../hooks/useLongPress.js';

const resolveMediaUrl = (url) => {
  if (!url || !BASE_URL) return url;
  if (url.startsWith('/')) return `${BASE_URL}${url}`;
  return url;
};
import { Avatar, PrivacyBadge } from '../ui/SimpleComponents.jsx';
import ImageLightbox from '../ui/ImageLightbox.jsx';
import MessageWithEmbeds from './MessageWithEmbeds.jsx';
import EventCard from '../calendar/EventCard.jsx';
import RollCard from '../ttrpg/RollCard.jsx';
import AudioPlayer from '../media/AudioPlayer.jsx';
import VideoPlayer from '../media/VideoPlayer.jsx';
import { T } from '../../config/terminology.js';
import ExpiryBadge from './ExpiryBadge.jsx';
import { PingSignatureMark } from '../ui/KeyFingerprint.jsx';
import { authorNodeOf, isOwnPing, sameAuthor } from '../../utils/people.js';

const getFirstLine = (content) => {
  if (!content) return '';
  const text = content.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  if (text.length <= 60) return text;
  return text.substring(0, 57) + '...';
};

const truncateForQuote = (content, maxLen = 60) => {
  if (!content) return '';
  const text = content.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  if (text.length <= maxLen) return text;
  return text.substring(0, maxLen - 1) + '…';
};

const isWithinGroupWindow = (a, b) =>
  Math.abs(new Date(a) - new Date(b)) < 5 * 60 * 1000;

const AVATAR_SIZE = 28;
const AVATAR_COL = AVATAR_SIZE + 8; // avatar + gap

// Touch devices have no real hover, so the action pill can't rely on :hover.
// Detect touch capability (covers Android/iOS Capacitor and touch laptops) to
// enable explicit tap-to-reveal instead.
const isTouchDevice = typeof window !== 'undefined' &&
  (('ontouchstart' in window) || (navigator.maxTouchPoints || 0) > 0);

const menuItemBase = {
  padding: '8px 12px',
  cursor: 'pointer',
  fontSize: '0.8rem',
  background: 'transparent',
  display: 'flex',
  alignItems: 'center',
  gap: '8px',
};

const MenuItem = ({ onClick, color, style, children }) => {
  const [hov, setHov] = useState(false);
  return (
    <div
      onClick={onClick}
      onMouseEnter={() => setHov(true)}
      onMouseLeave={() => setHov(false)}
      style={{ ...menuItemBase, color: color || 'var(--text-primary)', background: hov ? 'var(--bg-hover)' : 'transparent', ...style }}
    >
      {children}
    </div>
  );
};

const Message = ({
  message, depth = 0, onReply, onDelete, onEdit, onSaveEdit, onCancelEdit,
  editingMessageId, editContent, setEditContent, currentUserId, highlightId,
  collapsed, onToggleCollapse, isMobile, contentCollapsed = {},
  onToggleContentCollapse, onReact, onMessageClick, participants = [],
  contacts = [], onShowProfile, onReport, onFocus, onShare, wave,
  onNavigateToWave, currentWaveId, unreadCountsByWave = {},
  autoFocusMessages = false, fetchAPI, onOpenThread, isInThreadPanel = false,
  currentUser, moveSource, onStartMove, onCompleteMove,
  isFirstInGroup = true,
  parentPing = null,
  threadReplyCount = 0,
  onScrollToMessage = null,
  onOpenEvent = null,          // event card → full detail (v2.72.0)
  onTogglePin = null,          // pin/unpin this ping for the whole wave (v2.74.0)
  waveEncrypted = false,
  showToast,
  canRemovePings = false,      // remove other people's pings (v2.140.0)
}) => {
  const config = PRIVACY_LEVELS[message.privacy] || PRIVACY_LEVELS.private;
  const isHighlighted = highlightId === message.id;

  const hasVisibleChildren = (children) => {
    if (!children || children.length === 0) return false;
    return children.some(child => !child.deleted || hasVisibleChildren(child.children));
  };
  const hasChildren = hasVisibleChildren(message.children);
  const isCollapsed = collapsed[message.id];
  const isDeleted = message.deleted;
  const canDelete = !isDeleted && isOwnPing(message, currentUserId);
  // Someone else's ping, as wave staff or a Community moderator. The server
  // decides (rank included); this only offers it.
  const canRemove = !isDeleted && !canDelete && canRemovePings && !!onDelete;
  const isEditing = !isDeleted && editingMessageId === message.id;

  const [showReactionPicker, setShowReactionPicker] = useState(false);
  const [showMessageMenu, setShowMessageMenu] = useState(false);
  const [menuDropUp, setMenuDropUp] = useState(true); // flip the ⋮ menu up/down to fit
  const [menuMaxHeight, setMenuMaxHeight] = useState(null); // room actually available on the chosen side
  const menuBtnRef = useRef(null);
  const [lightboxImage, setLightboxImage] = useState(null);
  const [showReaderList, setShowReaderList] = useState(false);
  const [isHovered, setIsHovered] = useState(false);
  // Touch-only: explicit tap reveals the action pill (desktop uses CSS :hover).
  const [actionsRevealed, setActionsRevealed] = useState(false);

  useEffect(() => {
    if (!showMessageMenu && !showReactionPicker && !actionsRevealed) return;
    const handleOutsideClick = () => {
      setShowMessageMenu(false);
      setShowReactionPicker(false);
      setActionsRevealed(false);
    };
    document.addEventListener('click', handleOutsideClick);
    return () => document.removeEventListener('click', handleOutsideClick);
  }, [showMessageMenu, showReactionPicker, actionsRevealed]);

  useEffect(() => {
    const handleOtherMenuOpen = (e) => {
      if (e.detail !== message.id) {
        setShowMessageMenu(false);
        setShowReactionPicker(false);
        setActionsRevealed(false);
      }
    };
    document.addEventListener('cortex:message-menu-open', handleOtherMenuOpen);
    return () => document.removeEventListener('cortex:message-menu-open', handleOtherMenuOpen);
  }, [message.id]);

  const isUnread = !isDeleted && message.is_unread && !isOwnPing(message, currentUserId);
  const isAtDepthLimit = depth >= THREAD_DEPTH_LIMIT;

  const countAllChildren = (children) => {
    if (!children) return 0;
    return children.reduce((acc, child) => acc + 1 + countAllChildren(child.children), 0);
  };
  const totalChildCount = hasChildren ? countAllChildren(message.children) : 0;

  const countUnreadChildren = (children) => {
    if (!children) return 0;
    return children.reduce((acc, child) => {
      const u = !child.deleted && child.is_unread && !isOwnPing(child, currentUserId) ? 1 : 0;
      return acc + u + countUnreadChildren(child.children);
    }, 0);
  };
  const unreadChildCount = isCollapsed && hasChildren ? countUnreadChildren(message.children) : 0;

  const isLongMessage = React.useMemo(() => {
    if (message.deleted) return false;
    if (message.media_type === 'audio' || message.media_type === 'video') return true;
    if (!message.content) return false;
    if (message.content.length > 150) return true;
    if (message.content.includes('<img')) return true;
    if (message.content.includes('class="file-attachment"')) return true;
    return false;
  }, [message.content, message.media_type, message.deleted]);

  const isContentCollapsed = contentCollapsed[message.id];
  // 💯, 🤣 and 😡 added in v2.87.0. Inserted beside their nearest relatives
  // rather than appended, so the row still reads positive → funny → thoughtful
  // → negative; the existing emoji keep their relative order, so nobody's
  // muscle memory for the first few moves.
  const quickReactions = ['👍', '☝️', '❤️', '💯', '😂', '🤣', '🎉', '🤔', '👏', '😢', '😡', '🖕', '😮', '🤦'];

  // ===== Touch gestures (v2.77.0) =====
  // Every one of these mirrors a control that already exists; nothing here is
  // the only way to do anything. Declared above the early return below, because
  // hooks cannot be called conditionally.
  // Disabled mid-move: while a move is in flight every tap is choosing a
  // destination, and a swipe would hijack that.
  const gesturesEnabled = isTouchDevice && !isDeleted && !moveSource;

  const swipeRowRef = useRef(null);
  const swipe = useSwipeActions(swipeRowRef, {
    enabled: gesturesEnabled,
    onSwipeRight: onReply ? () => onReply(message) : null,
    onSwipeLeft: onTogglePin ? () => onTogglePin(message) : null,
  });

  const longPress = useLongPress(() => {
    document.dispatchEvent(new CustomEvent('cortex:message-menu-open', { detail: message.id }));
    setShowMessageMenu(true);
  }, { enabled: gesturesEnabled });

  if (isDeleted && !hasChildren) return null;

  const isMoving = moveSource && moveSource.messageId === message.id;
  const isMoveTarget = moveSource && !isMoving && !isDeleted;
  const canMove = !isDeleted && currentUser && onStartMove && !moveSource &&
    (isOwnPing(message, currentUserId) || canAccess(currentUser, 'moderator'));

  const handleMessageClick = (e) => {
    e.stopPropagation();
    if (showMessageMenu || showReactionPicker) {
      setShowMessageMenu(false);
      setShowReactionPicker(false);
      return;
    }
    if (isMoveTarget && onCompleteMove) { onCompleteMove(message.id); return; }
    if (isUnread && onMessageClick) onMessageClick(message.id);
    if (autoFocusMessages && hasChildren && onOpenThread && !isDeleted) onOpenThread(message);
    // On touch (no hover) a tap reveals the action pill so the user can react.
    // Closing siblings keeps only one revealed at a time.
    if (isTouchDevice && canShowActions && !(autoFocusMessages && hasChildren && onOpenThread && !isDeleted)) {
      if (!actionsRevealed) {
        document.dispatchEvent(new CustomEvent('cortex:message-menu-open', { detail: message.id }));
      }
      setActionsRevealed(v => !v);
    }
  };

  const ts = new Date(message.created_at);
  const timeStr = ts.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const dateStr = ts.toLocaleDateString([], { month: 'numeric', day: 'numeric', year: '2-digit' });

  // Pill is always mounted (when allowed) and shown/hidden via CSS :hover so it
  // works for messages auto-scrolled under a stationary cursor. isHovered (JS
  // mouseenter) still drives cosmetic-only bits like the row background.
  const canShowActions = !isDeleted && !isEditing;

  return (
    <div data-message-id={message.id} style={{ position: 'relative', overflow: swipe.offset ? 'hidden' : undefined }}>
      {/* Swipe hint (v2.77.0) — sits behind the row and is revealed as it moves.
          Purely decorative: aria-hidden, because the actions it mirrors are
          already reachable from the ⋮ menu by keyboard and screen reader. */}
      {swipe.offset !== 0 && (
        <div
          aria-hidden="true"
          style={{
            position: 'absolute', inset: 0,
            display: 'flex', alignItems: 'center',
            justifyContent: swipe.direction === 'right' ? 'flex-start' : 'flex-end',
            padding: '0 20px', pointerEvents: 'none',
            color: swipe.armed ? 'var(--accent-amber)' : 'var(--text-muted)',
            fontFamily: 'monospace', fontSize: '0.72rem', letterSpacing: '0.08em',
            opacity: swipe.progress,
          }}
        >
          {swipe.direction === 'right'
            ? `↩ ${swipe.armed ? 'RELEASE TO REPLY' : 'REPLY'}`
            : `📌 ${swipe.armed ? (message.pinned_at ? 'RELEASE TO UNPIN' : 'RELEASE TO PIN') : (message.pinned_at ? 'UNPIN' : 'PIN')}`}
        </div>
      )}
      {/* Message row */}
      <div
        className="cortex-msg-row"
        onClickCapture={isMoveTarget ? (e) => { e.stopPropagation(); e.preventDefault(); onCompleteMove(message.id); } : undefined}
        onClick={(e) => {
          // A long-press that fired already opened the menu; the click the
          // browser synthesises afterwards must not also count as a tap.
          if (longPress.didFire()) { e.stopPropagation(); return; }
          handleMessageClick(e);
        }}
        onMouseEnter={() => setIsHovered(true)}
        onMouseLeave={() => setIsHovered(false)}
        ref={swipeRowRef}
        {...(gesturesEnabled ? {
          onTouchStart: longPress.onTouchStart,
          onTouchMove: longPress.onTouchMove,
          onTouchEnd: longPress.onTouchEnd,
          onTouchCancel: longPress.onTouchCancel,
        } : {})}
        style={{
          transform: swipe.offset ? `translateX(${swipe.offset}px)` : undefined,
          // One transition for both (CORTEX-QUAL-002): a second `transition` key
          // further down used to override this one, so a released swipe snapped
          // back instead of settling. Nothing animates transform while dragging.
          transition: swipe.settling ? 'transform 180ms ease-out, background 0.1s ease' : 'background 0.1s ease',
          position: 'relative',
          display: 'flex',
          gap: '8px',
          paddingTop: isFirstInGroup ? (isMobile ? '10px' : '7px') : '1px',
          paddingBottom: '1px',
          paddingLeft: '12px',
          // Constant. This used to be `actionsRevealed ? '90px' : '12px'`, the
          // touch-side twin of the `:hover` padding removed in v2.83.2 — and it
          // had exactly the same effect: revealing the pill narrowed the text
          // column, re-wrapped the text and changed the row's height, so the
          // ping squished under the finger that tapped it. The second tap
          // cleared the padding while a stuck `:hover` kept the pill visible,
          // which is why tapping twice appeared to "fix" the layout.
          // The pill is position:absolute over the row's top-right corner, so
          // it never needed reserved space on either input type.
          paddingRight: '12px',
          background: isMoving ? 'rgba(255, 210, 63, 0.08)'
            : isHighlighted ? `${config.color}15`
            : isUnread ? 'var(--accent-amber)08'
            : isHovered ? 'var(--bg-hover)'
            : 'transparent',
          borderLeft: isUnread ? '2px solid var(--accent-amber)'
            : isMoving ? '2px solid var(--accent-amber)'
            : '2px solid transparent',
          cursor: isMoveTarget ? 'pointer'
            : (isUnread || (autoFocusMessages && hasChildren && onOpenThread && !isDeleted)) ? 'pointer'
            : 'default',
          opacity: isDeleted ? 0.5 : isMoving ? 0.6 : 1,
          outline: isMoveTarget && isHovered ? '1px solid var(--accent-amber)' : 'none',
        }}
      >
        {/* Left avatar column */}
        <div style={{ width: AVATAR_SIZE, flexShrink: 0, position: 'relative', paddingTop: isFirstInGroup ? '1px' : 0 }}>
          {isFirstInGroup ? (
            <div
              style={{ cursor: onShowProfile ? 'pointer' : 'default' }}
              onClick={onShowProfile && message.author_id
                ? (e) => { e.stopPropagation(); onShowProfile(message.author_id, authorNodeOf(message)); }
                : undefined}
            >
              <Avatar
                letter={message.sender_avatar || '?'}
                color={config.color}
                size={AVATAR_SIZE}
                imageUrl={message.sender_avatar_url}
              />
            </div>
          ) : isHovered ? (
            <>
              <span
                style={{
                  position: 'absolute',
                  right: 0,
                  top: '50%',
                  transform: 'translateY(-50%)',
                  fontSize: '0.5rem',
                  color: 'var(--text-muted)',
                  whiteSpace: 'nowrap',
                  fontFamily: 'monospace',
                  lineHeight: 1,
                  cursor: (!isDeleted && message.readBy?.length > 0) ? 'pointer' : 'default',
                }}
                onClick={(!isDeleted && message.readBy?.length > 0)
                  ? (e) => { e.stopPropagation(); setShowReaderList(v => !v); }
                  : undefined}
              >
                {timeStr}{!isDeleted && message.readBy?.length > 0 ? ` ✓${message.readBy.length}` : ''}
              </span>
              {showReaderList && !isDeleted && message.readBy?.length > 0 && (
                <div
                  onClick={(e) => e.stopPropagation()}
                  style={{
                    position: 'absolute', top: '100%', left: 0, marginTop: '2px', zIndex: 50,
                    background: 'var(--bg-elevated)', border: '1px solid var(--accent-green)40',
                    borderRadius: '4px', padding: '4px 6px',
                    display: 'flex', flexWrap: 'wrap', gap: '3px', maxWidth: '220px',
                  }}
                >
                  {message.readBy.map(userId => {
                    const p = participants.find(q => q.id === userId);
                    return (
                      <span key={userId} title={p?.handle || ''} style={{
                        padding: '1px 4px', background: 'var(--accent-green)15',
                        border: '1px solid var(--accent-green)40', color: 'var(--accent-green)',
                        fontSize: '0.55rem', fontFamily: 'monospace',
                      }}>{p ? p.name : userId}</span>
                    );
                  })}
                </div>
              )}
            </>
          ) : null}
        </div>

        {/* Content column */}
        <div style={{ flex: 1, minWidth: 0 }}>
          {/* A ping without a header (not first in its group) still shows how
              long it has left (v2.122.0). */}
          {!isFirstInGroup && !isDeleted && message.expiresAt && (
            <span style={{ float: 'right', marginLeft: '6px', lineHeight: 1.6 }}><ExpiryBadge expiresAt={message.expiresAt} /></span>
          )}
          {/* Pinned marker (v2.74.0) */}
          {message.pinned_at && !isDeleted && (
            <div style={{
              color: 'var(--accent-amber)', fontFamily: 'monospace', fontSize: '0.58rem',
              letterSpacing: '0.12em', textTransform: 'uppercase', marginBottom: '2px',
            }}>
              📌 Pinned
            </div>
          )}
          {/* Name + timestamp (first in group only) */}
          {isFirstInGroup && (
            <div style={{ display: 'flex', alignItems: 'baseline', gap: '8px', marginBottom: '1px', position: 'relative' }}>
              <span
                style={{
                  color: config.color,
                  fontSize: isMobile ? '0.85rem' : '0.8rem',
                  fontWeight: 600,
                  cursor: onShowProfile ? 'pointer' : 'default',
                }}
                onClick={onShowProfile && message.author_id
                  ? (e) => { e.stopPropagation(); onShowProfile(message.author_id, authorNodeOf(message)); }
                  : undefined}
              >
                {message.sender_name}
                {/* Inside the name, so it stays with it when the name wraps (v2.151.0). */}
                {message.format === 2 && <>{'\u00a0'}<PingSignatureMark ping={message} name={message.sender_name} /></>}
              </span>
              <span style={{ color: 'var(--text-muted)', fontSize: '0.6rem', fontFamily: 'monospace' }}>
                {dateStr} {timeStr}
              </span>
              {!isDeleted && message.readBy?.length > 0 && (
                <span
                  onClick={(e) => { e.stopPropagation(); setShowReaderList(v => !v); }}
                  style={{ color: 'var(--accent-green)', fontSize: '0.6rem', fontFamily: 'monospace', cursor: 'pointer', userSelect: 'none' }}
                  title="Read by"
                >✓{message.readBy.length}</span>
              )}
              {!isDeleted && message.expiresAt && <ExpiryBadge expiresAt={message.expiresAt} />}
              {wave?.privacy !== message.privacy && <PrivacyBadge level={message.privacy} compact />}
              {showReaderList && message.readBy?.length > 0 && (
                <div
                  onClick={(e) => e.stopPropagation()}
                  style={{
                    position: 'absolute', top: '100%', left: 0, marginTop: '2px', zIndex: 50,
                    background: 'var(--bg-elevated)', border: '1px solid var(--accent-green)40',
                    borderRadius: '4px', padding: '4px 6px',
                    display: 'flex', flexWrap: 'wrap', gap: '3px', maxWidth: '220px',
                  }}
                >
                  {message.readBy.map(userId => {
                    const p = participants.find(q => q.id === userId);
                    return (
                      <span key={userId} title={p?.handle || ''} style={{
                        padding: '1px 4px', background: 'var(--accent-green)15',
                        border: '1px solid var(--accent-green)40', color: 'var(--accent-green)',
                        fontSize: '0.55rem', fontFamily: 'monospace',
                      }}>{p ? p.name : userId}</span>
                    );
                  })}
                </div>
              )}
            </div>
          )}
          {/* Why a signed ping is held back or flagged (v2.151.0) */}
          {message.format === 2 && !isDeleted && <PingSignatureMark ping={message} name={message.sender_name} always />}
          {/* Compact parent quote for replies */}
          {parentPing && !isDeleted && (
            <div
              onClick={onScrollToMessage ? () => onScrollToMessage(parentPing.id) : undefined}
              style={{
                fontSize: '0.7rem',
                color: 'var(--text-muted)',
                marginBottom: '2px',
                display: 'flex',
                alignItems: 'center',
                gap: '4px',
                overflow: 'hidden',
                fontFamily: 'monospace',
                cursor: onScrollToMessage ? 'pointer' : 'default',
                opacity: 0.85,
              }}
              title={onScrollToMessage ? 'Jump to original message' : undefined}
            >
              <span style={{ color: 'var(--accent-teal)', flexShrink: 0 }}>↩</span>
              <span style={{ color: config.color, flexShrink: 0, fontWeight: 600 }}>{parentPing.sender_name}:</span>
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', opacity: 0.65, fontStyle: parentPing.deleted ? 'italic' : undefined }}>
                {/* v2.122.0 — the quote must not outlive what it quotes. */}
                {parentPing.expired ? `⏳ ${T.ping} expired` : parentPing.deleted ? '[deleted]' : truncateForQuote(parentPing.content)}
              </span>
            </div>
          )}

          {/* Depth limit notice */}
          {isAtDepthLimit && (
            <div style={{
              marginBottom: '4px',
              padding: '3px 8px',
              background: 'var(--accent-teal)10',
              border: '1px solid var(--accent-teal)40',
              borderLeft: '3px solid var(--accent-teal)',
              fontSize: '0.65rem',
              color: 'var(--accent-teal)',
              fontFamily: 'monospace',
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
            }}>
              <span>⬡</span>
              <span>{T.Thread} depth limit — open {T.thread} to continue</span>
            </div>
          )}
          {depth > THREAD_DEPTH_LIMIT && (
            <div style={{
              marginBottom: '4px',
              padding: '2px 6px',
              background: 'var(--bg-elevated)',
              border: '1px solid var(--border-subtle)',
              borderLeft: '2px solid var(--text-dim)',
              fontSize: '0.6rem',
              color: 'var(--text-dim)',
              fontFamily: 'monospace',
              display: 'flex',
              alignItems: 'center',
              gap: '4px',
            }}>
              <span>⬡</span>
              <span>Depth: {depth}</span>
            </div>
          )}

          {/* Content area */}
          {isEditing ? (
            <div style={{ marginBottom: '6px' }}>
              <textarea
                value={editContent}
                onChange={(e) => setEditContent(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && e.ctrlKey) onSaveEdit(message.id);
                  else if (e.key === 'Escape') onCancelEdit();
                }}
                style={{
                  width: '100%',
                  minHeight: '60px',
                  padding: '6px 8px',
                  background: 'var(--bg-elevated)',
                  border: '1px solid var(--accent-amber)',
                  color: 'var(--text-secondary)',
                  fontFamily: 'monospace',
                  fontSize: isMobile ? '0.95rem' : '0.85rem',
                  resize: 'vertical',
                  boxSizing: 'border-box',
                }}
                placeholder={`Edit your ${T.ping}...`}
                autoFocus
              />
              <div style={{ display: 'flex', gap: '6px', marginTop: '6px' }}>
                <button onClick={() => onSaveEdit(message.id)} style={{
                  padding: isMobile ? '8px 12px' : '4px 10px',
                  background: 'var(--accent-green)20', border: '1px solid var(--accent-green)',
                  color: 'var(--accent-green)', cursor: 'pointer', fontFamily: 'monospace',
                  fontSize: isMobile ? '0.85rem' : '0.75rem',
                }}>💾 SAVE (Ctrl+Enter)</button>
                <button onClick={onCancelEdit} style={{
                  padding: isMobile ? '8px 12px' : '4px 10px',
                  background: 'transparent', border: '1px solid var(--text-dim)',
                  color: 'var(--text-dim)', cursor: 'pointer', fontFamily: 'monospace',
                  fontSize: isMobile ? '0.85rem' : '0.75rem',
                }}>✕ CANCEL (Esc)</button>
              </div>
            </div>
          ) : isDeleted ? (
            <div style={{
              color: 'var(--text-muted)', fontSize: isMobile ? '0.95rem' : '0.85rem',
              fontStyle: 'italic', marginBottom: '2px',
            }}>
              {/* v2.122.0 — an expired ping stays only as this, and only when
                  replies need it to hang from (like a deleted one). */}
              {message.expired ? `⏳ ${T.Ping} expired` : '[Message deleted]'}
            </div>
          ) : isContentCollapsed ? (
            <div
              onClick={(e) => { e.stopPropagation(); onToggleContentCollapse?.(message.id); }}
              style={{
                cursor: 'pointer', color: 'var(--text-muted)',
                fontSize: isMobile ? '0.85rem' : '0.8rem', marginBottom: '2px',
                display: 'flex', alignItems: 'center', gap: '8px',
                padding: '3px 6px', background: 'var(--bg-hover)', borderRadius: '3px',
              }}
            >
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>
                {getFirstLine(message.content)}
              </span>
              {message.media_type === 'audio' && <span title="Audio">🎵</span>}
              {message.media_type === 'video' && <span title="Video">🎬</span>}
              {message.content?.includes('<img') && <span title="Image">🖼️</span>}
              {message.content?.includes('class="file-attachment"') && <span title="File">📎</span>}
            </div>
          ) : (
            <div
              className="cortex-msg-body"
              onClick={(e) => {
                if (e.target.tagName === 'IMG' && e.target.classList.contains('zoomable-image')) {
                  e.stopPropagation();
                  setLightboxImage(e.target.src);
                }
              }}
              style={{
                color: 'var(--text-primary)', fontSize: isMobile ? '0.95rem' : '0.85rem',
                fontFamily: 'var(--app-font)',
                lineHeight: 1.5, marginBottom: '2px',
                wordBreak: 'break-word', whiteSpace: 'pre-wrap', overflow: 'hidden',
              }}
            >
              {/* Event card (v2.72.0). The ping's own content is a plaintext
                  fallback ("📅 Title") for anything that cannot render this, so
                  when the card shows we deliberately do not show it as well. */}
              {message.event_id ? (
                <EventCard
                  eventId={message.event_id}
                  fetchAPI={fetchAPI}
                  currentUser={currentUser}
                  isMobile={isMobile}
                  waveEncrypted={waveEncrypted}
                  showToast={showToast}
                  onOpen={onOpenEvent}
                />
              ) : message.roll_id ? (
                /* Dice roll (v2.158.0): the ping's text is the roll's label. */
                <RollCard
                  waveId={message.wave_id || message.waveId}
                  rollId={message.roll_id}
                  label={message.content}
                  fetchAPI={fetchAPI}
                  isMobile={isMobile}
                />
              ) : message.content && (
                <MessageWithEmbeds
                  content={message.content}
                  participants={participants}
                  contacts={contacts}
                  onMentionClick={onShowProfile}
                  fetchAPI={fetchAPI}
                  waveId={wave?.id || currentWaveId}
                />
              )}
              {message.media_type === 'audio' && message.media_url && (
                <div style={{ marginTop: message.content ? '6px' : 0 }}>
                  <AudioPlayer src={resolveMediaUrl(message.media_url)} duration={message.media_duration} isMobile={isMobile} />
                </div>
              )}
              {message.media_type === 'video' && message.media_url && (
                <div style={{ marginTop: message.content ? '6px' : 0 }}>
                  <VideoPlayer src={resolveMediaUrl(message.media_url)} duration={message.media_duration} isMobile={isMobile} />
                </div>
              )}
            </div>
          )}

          {/* Reactions */}
          {!isDeleted && message.reactions && Object.keys(message.reactions).length > 0 && (
            <div style={{ display: 'flex', gap: '3px', flexWrap: 'wrap', alignItems: 'center', marginBottom: '2px' }}>
              {Object.entries(message.reactions).map(([emoji, userIds]) => {
                const hasReacted = userIds.includes(currentUserId);
                return (
                  <button key={emoji} onClick={onReact ? () => onReact(message.id, emoji) : undefined}
                    disabled={!onReact}
                    style={{
                    padding: '1px 4px',
                    background: hasReacted ? 'var(--accent-amber)20' : 'var(--bg-hover)',
                    border: 'none', cursor: 'pointer',
                    color: hasReacted ? 'var(--accent-amber)' : 'var(--text-dim)',
                    fontSize: isMobile ? '0.8rem' : '0.75rem',
                    display: 'flex', alignItems: 'center', gap: '2px', borderRadius: '2px',
                  }}>
                    <span>{emoji}</span>
                    <span style={{ fontSize: '0.6rem', fontFamily: 'monospace' }}>{userIds.length}</span>
                  </button>
                );
              })}
            </div>
          )}


          {/* Thread reply count link (threaded mode) */}
          {message.threaded && !isInThreadPanel && onOpenThread && (hasChildren || threadReplyCount > 0) && (
            <div
              onClick={() => onOpenThread(message)}
              style={{
                marginTop: '2px', cursor: 'pointer',
                fontSize: isMobile ? '0.75rem' : '0.7rem',
                color: 'var(--accent-teal)', fontFamily: 'monospace',
                display: 'flex', alignItems: 'center', gap: '6px',
              }}
            >
              <span style={{ opacity: 0.7 }}>↳</span>
              <span>{threadReplyCount || totalChildCount} {(threadReplyCount || totalChildCount) === 1 ? 'reply' : 'replies'}</span>
              <span style={{ opacity: 0.5, fontSize: '0.6rem' }}>— view {T.thread}</span>
            </div>
          )}

          {/* Collapsed thread indicator */}
          {isCollapsed && hasChildren && (
            <div
              onClick={(e) => { e.stopPropagation(); onToggleCollapse(message.id); }}
              style={{
                marginTop: '2px', cursor: 'pointer',
                fontSize: isMobile ? '0.75rem' : '0.7rem',
                color: 'var(--accent-amber)', fontFamily: 'monospace',
                display: 'flex', alignItems: 'center', gap: '4px',
              }}
            >
              <span>▶</span>
              <span>{totalChildCount} {totalChildCount === 1 ? 'reply' : 'replies'}</span>
              {unreadChildCount > 0 && (
                <span style={{
                  background: 'var(--accent-amber)', color: 'var(--bg-surface)',
                  padding: '0 3px', fontSize: '0.55rem', borderRadius: '2px',
                }}>
                  {unreadChildCount} new
                </span>
              )}
            </div>
          )}
        </div>

        {/* Hover action pill (visibility controlled by CSS :hover) */}
        {canShowActions && (
          <div
            className={`cortex-msg-actions${(actionsRevealed || showMessageMenu || showReactionPicker) ? ' cortex-actions-open' : ''}`}
            onClick={(e) => e.stopPropagation()}
            style={{
              position: 'absolute',
              top: '4px',
              right: '8px',
              display: 'flex',
              alignItems: 'center',
              gap: '1px',
              background: 'var(--bg-elevated)',
              border: '1px solid var(--border-primary)',
              borderRadius: '4px',
              padding: '2px 3px',
              zIndex: 20,
              boxShadow: '0 2px 8px rgba(0,0,0,0.3)',
            }}
          >
            {/* React — hidden entirely when the wave has reactions switched off (v2.82.0) */}
            {onReact && (
            <div style={{ position: 'relative' }}>
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  if (!showReactionPicker) document.dispatchEvent(new CustomEvent('cortex:message-menu-open', { detail: message.id }));
                  setShowReactionPicker(!showReactionPicker);
                }}
                title="React"
                style={{ padding: '3px 5px', background: 'transparent', border: 'none', color: 'var(--text-dim)', cursor: 'pointer', fontSize: '0.8rem' }}
              >😀</button>
              {showReactionPicker && (
                <div
                  onClick={(e) => e.stopPropagation()}
                  // Explicit opt-out as well as the scroll detection: scrolling
                  // this row sideways to reach an emoji must never be read as a
                  // swipe on the ping underneath it (v2.78.0).
                  data-no-swipe=""
                  style={{
                    position: 'absolute', bottom: '100%', right: 0, marginBottom: '4px', zIndex: 30,
                    background: 'var(--bg-surface)', border: '1px solid var(--border-subtle)',
                    padding: '4px', display: 'flex', flexWrap: 'nowrap', gap: '2px',
                    // 260px on mobile (was 200px): at 14 reactions the old width
                    // showed about six, so the three added in v2.87.0 would have
                    // landed off-screen behind a scroll nobody knew to make. Still
                    // narrow enough to sit inside the row on a small phone.
                    overflowX: 'auto', maxWidth: isMobile ? '260px' : 'max-content',
                    WebkitOverflowScrolling: 'touch',
                  }}
                >
                  {quickReactions.map(emoji => (
                    <button key={emoji}
                      onClick={() => { onReact(message.id, emoji); setShowReactionPicker(false); }}
                      style={{ padding: isMobile ? '6px' : '4px', background: 'transparent', border: 'none', cursor: 'pointer', fontSize: isMobile ? '1.3rem' : '1rem', flexShrink: 0 }}
                    >{emoji}</button>
                  ))}
                </div>
              )}
            </div>
            )}

            {/* Reply — the whole affordance disappears when the wave has
                replies switched off (v2.82.0); the server refuses them anyway. */}
            {onReply && (isAtDepthLimit && onOpenThread ? (
              <button onClick={() => onOpenThread(message)} title={`Open ${T.thread} to reply`} style={{
                padding: '3px 5px', background: 'transparent', border: 'none',
                color: 'var(--accent-teal)', cursor: 'pointer', fontSize: '0.75rem',
              }}>↳</button>
            ) : (
              <button onClick={() => onReply(message)} title="Reply" style={{
                padding: '3px 5px', background: 'transparent', border: 'none',
                color: 'var(--text-dim)', cursor: 'pointer', fontSize: '0.75rem',
              }}>↵</button>
            ))}

            {/* Collapse/Expand thread */}
            {hasChildren && (
              <button onClick={() => onToggleCollapse(message.id)} title={isCollapsed ? 'Expand' : 'Collapse'} style={{
                padding: '3px 5px', background: 'transparent', border: 'none',
                color: 'var(--accent-amber)', cursor: 'pointer', fontSize: '0.65rem',
              }}>{isCollapsed ? `▶${totalChildCount}` : '▼'}</button>
            )}

            {/* Collapse/Expand content */}
            {isLongMessage && onToggleContentCollapse && (
              <button
                onClick={(e) => { e.stopPropagation(); onToggleContentCollapse(message.id); }}
                title={isContentCollapsed ? 'Expand message' : 'Collapse message'}
                style={{ padding: '3px 5px', background: 'transparent', border: 'none', color: 'var(--accent-teal)', cursor: 'pointer', fontSize: '0.65rem' }}
              >{isContentCollapsed ? '◀' : '◆'}</button>
            )}

            {/* Three-dot menu */}
            <div style={{ position: 'relative' }}>
              <button
                ref={menuBtnRef}
                onClick={(e) => {
                  e.stopPropagation();
                  if (!showMessageMenu) {
                    // Flip the menu to fit. Measure against the scrolling
                    // container that CLIPS this menu, not the viewport: the wave
                    // header/context bar and the compose bar sit inside the
                    // viewport but outside the scroller, so viewport maths hands
                    // the menu space it cannot use and it opens underneath them.
                    const rect = menuBtnRef.current?.getBoundingClientRect();
                    if (rect) {
                      let clip = null;
                      for (let el = menuBtnRef.current.parentElement; el; el = el.parentElement) {
                        const oy = window.getComputedStyle(el).overflowY;
                        if (oy === 'auto' || oy === 'scroll') { clip = el; break; }
                      }
                      const bounds = clip
                        ? clip.getBoundingClientRect()
                        : { top: 0, bottom: window.innerHeight };
                      const MARGIN = 8;
                      const MENU_EST = 240; // generous estimate of menu height (px)
                      const spaceAbove = rect.top - bounds.top - MARGIN;
                      const spaceBelow = bounds.bottom - rect.bottom - MARGIN;
                      const dropUp = spaceAbove >= MENU_EST || spaceAbove >= spaceBelow;
                      setMenuDropUp(dropUp);
                      // Cap to the room that exists, so a menu fitting neither
                      // side scrolls internally instead of hiding behind chrome.
                      setMenuMaxHeight(Math.max(120, Math.floor(dropUp ? spaceAbove : spaceBelow)));
                    }
                    document.dispatchEvent(new CustomEvent('cortex:message-menu-open', { detail: message.id }));
                  }
                  setShowMessageMenu(!showMessageMenu);
                }}
                title="More"
                aria-label="Message actions"
                aria-haspopup="true"
                aria-expanded={showMessageMenu}
                style={{ padding: '3px 5px', background: showMessageMenu ? 'var(--bg-hover)' : 'transparent', border: 'none', color: 'var(--text-dim)', cursor: 'pointer', fontSize: '0.75rem' }}
              >⋮</button>
              {showMessageMenu && (
                <div
                  style={{
                    position: 'absolute', right: 0,
                    ...(menuDropUp
                      ? { bottom: '100%', marginBottom: '4px' }
                      : { top: '100%', marginTop: '4px' }),
                    background: 'var(--bg-elevated)', border: '1px solid var(--border-primary)',
                    borderRadius: '4px', boxShadow: '0 4px 12px rgba(0,0,0,0.3)',
                    minWidth: '150px', zIndex: 1000,
                    ...(menuMaxHeight ? { maxHeight: `${menuMaxHeight}px`, overflowY: 'auto' } : {}),
                  }}
                  onClick={(e) => e.stopPropagation()}
                >
                  <div style={{ padding: '4px 0' }}>
                    {wave?.privacy === 'public' && onShare && (
                      <MenuItem onClick={() => { onShare(message); setShowMessageMenu(false); }}>
                        <span>⤴</span><span>Share</span>
                      </MenuItem>
                    )}
                    {onOpenThread && !isInThreadPanel && (
                      <MenuItem
                        color="var(--accent-teal)"
                        onClick={async () => {
                          setShowMessageMenu(false);
                          if (fetchAPI) {
                            try { await fetchAPI(`/pings/${encodeURIComponent(message.id)}/thread`, { method: 'POST' }); } catch {}
                          }
                          if (!message.threaded) onOpenThread(message);
                        }}
                      >
                        <span>↳</span><span>{message.threaded ? 'Unthread' : `${T.Thread}`}</span>
                      </MenuItem>
                    )}
                    {onTogglePin && !isDeleted && (
                      <MenuItem
                        color="var(--accent-amber)"
                        onClick={() => { onTogglePin(message); setShowMessageMenu(false); }}
                      >
                        <span>📌</span><span>{message.pinned_at ? 'Unpin' : 'Pin'}</span>
                      </MenuItem>
                    )}
                    {canMove && (
                      <MenuItem color="var(--accent-amber)" onClick={() => { onStartMove(message, wave?.id); setShowMessageMenu(false); }}>
                        <span>↕</span><span>Move</span>
                      </MenuItem>
                    )}
                    {canDelete && (
                      <MenuItem color="var(--accent-amber)" style={{ borderTop: '1px solid var(--border-subtle)' }} onClick={() => { onEdit(message); setShowMessageMenu(false); }}>
                        <span>✏</span><span>Edit</span>
                      </MenuItem>
                    )}
                    {canDelete && (
                      <MenuItem color="var(--accent-orange)" onClick={() => { onDelete(message); setShowMessageMenu(false); }}>
                        <span>✕</span><span>Delete</span>
                      </MenuItem>
                    )}
                    {canRemove && (
                      <MenuItem color="var(--accent-orange)" style={{ borderTop: '1px solid var(--border-subtle)' }} onClick={() => { onDelete(message); setShowMessageMenu(false); }}>
                        <span>✕</span><span>Remove</span>
                      </MenuItem>
                    )}
                    {onReport && !isOwnPing(message, currentUserId) && (
                      <MenuItem color="var(--text-muted)" style={{ borderTop: '1px solid var(--border-subtle)' }} onClick={() => { onReport(message); setShowMessageMenu(false); }}>
                        <span>⚑</span><span>Report</span>
                      </MenuItem>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Inline children (non-threaded or inside thread panel) */}
      {hasChildren && !isCollapsed && !(message.threaded && !isInThreadPanel) && (
        <div style={{
          marginLeft: `${12 + AVATAR_COL}px`,
          paddingLeft: '8px',
          borderLeft: '2px solid var(--border-subtle)',
          marginBottom: '2px',
        }}>
          {message.children.map((child, i) => {
            const prev = message.children[i - 1];
            const childIsFirstInGroup = !prev ||
              !sameAuthor(prev, child) ||
              !isWithinGroupWindow(prev.created_at, child.created_at);
            return (
              <Message
                key={child.id}
                message={child}
                depth={depth + 1}
                isFirstInGroup={childIsFirstInGroup}
                parentPing={i === 0 ? message : null}
                onReply={onReply}
                onDelete={onDelete}
                onEdit={onEdit}
                onSaveEdit={onSaveEdit}
                onCancelEdit={onCancelEdit}
                editingMessageId={editingMessageId}
                editContent={editContent}
                setEditContent={setEditContent}
                currentUserId={currentUserId}
                highlightId={highlightId}
                collapsed={collapsed}
                onToggleCollapse={onToggleCollapse}
                isMobile={isMobile}
                contentCollapsed={contentCollapsed}
                onToggleContentCollapse={onToggleContentCollapse}
                onReact={onReact}
                onMessageClick={onMessageClick}
                participants={participants}
                contacts={contacts}
                onShowProfile={onShowProfile}
                onReport={onReport}
                onFocus={onFocus}
                onShare={onShare}
                wave={wave}
                onNavigateToWave={onNavigateToWave}
                currentWaveId={currentWaveId}
                unreadCountsByWave={unreadCountsByWave}
                autoFocusMessages={autoFocusMessages}
                fetchAPI={fetchAPI}
                onOpenThread={onOpenThread}
                onTogglePin={onTogglePin}
                canRemovePings={canRemovePings}
                isInThreadPanel={isInThreadPanel}
                currentUser={currentUser}
                moveSource={moveSource}
                onStartMove={onStartMove}
                onCompleteMove={onCompleteMove}
              />
            );
          })}
        </div>
      )}

      {lightboxImage && <ImageLightbox src={lightboxImage} onClose={() => setLightboxImage(null)} />}
    </div>
  );
};

export default Message;
