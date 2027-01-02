import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { useAuth, useAPI } from '../hooks/useAPI.js';
import { useE2EE } from '../../e2ee-context.jsx';
import { useWebSocket } from '../hooks/useWebSocket.js';
import { useWindowSize } from '../hooks/useWindowSize.js';
import { VERSION, API_URL, BASE_URL, canAccess, FONT_SIZES, MESSAGE_FONTS, DEFAULT_MESSAGE_FONT } from '../config/constants.js';
import { setTerminology } from '../config/terminology.js';
import { getRandomTagline, SUCCESS, NOTIFICATION, formatError, GHOST_PROTOCOL } from '../../messages.js';
import { normaliseParty, applyPlayback } from '../utils/watchParty.js';
import { forgetWaveRolls } from '../utils/rolls.js';
import { storage } from '../utils/storage.js';
import { plainText } from '../utils/plainText.js';
import { startAttachmentSession, stopAttachmentSession } from '../utils/attachments.js';
import { updateAppBadge, subscribeToPush } from '../utils/pwa.js';
import { setupCapacitorPushListeners } from '../utils/capacitor-push.js';
import { updateDocumentTitle, startFaviconFlash, stopFaviconFlash } from '../utils/favicon.js';
import { getCachedWaveList, cacheWaveList, getCachedCommunityChannels, cacheCommunityChannels, getCachedCommunities } from '../utils/waveCache.js';
import WaveRail from '../components/waves/WaveRail.jsx';
import { groupWaves, unreadOf, UNCATEGORIZED_ID } from '../utils/waveGroups.js';
import { byPersonalOrder } from '../utils/listOrder.js';
import { useSystemBack } from '../hooks/useSystemBack.js';
import { NotificationSync } from '../utils/notification-sync.js';
import BottomNav from '../components/ui/BottomNav.jsx';
import { Toast, OfflineIndicator, VersionMismatchBanner, ScanLines, GlowText } from '../components/ui/SimpleComponents.jsx';
import NotificationBell from '../components/notifications/NotificationBell.jsx';
import CrawlBar from '../components/crawl/CrawlBar.jsx';
import WaveList from '../components/waves/WaveList.jsx';
import CategoryManagementModal from '../components/categories/CategoryManagementModal.jsx';
import AlertDetailModal from '../components/modals/AlertDetailModal.jsx';
import GhostProtocolModal from '../components/modals/GhostProtocolModal.jsx';
import SearchModal from '../components/search/SearchModal.jsx';
import ContactsView from '../components/contacts/ContactsView.jsx';
import ErrorBoundary from '../components/ui/ErrorBoundary.jsx';
import InstallPrompt from '../components/ui/InstallPrompt.jsx';
import UploadProgress from '../components/ui/UploadProgress.jsx';
import WaveView from '../components/waves/WaveView.jsx';
import FocusView from '../components/focus/FocusView.jsx';
import ThreadPanel from '../components/focus/ThreadPanel.jsx';
import CalendarReminderAlert from '../components/calendar/CalendarReminderAlert.jsx';
import { useVoiceCall } from '../hooks/useVoiceCall.js';
import { voiceCallService } from '../services/VoiceCallService.js';
// Eager, not lazy: a call has to be able to ring the moment it arrives.
import { IncomingCallScreen, InterruptedCallBar, RingbackTone, isMissedCall } from '../components/calls/DirectCallUI.jsx';
import { startNativeCalls, stopNativeRing, setCallOverLockScreen } from '../utils/nativeCalls.js';
import { reportClientVersion } from '../utils/clientReport.js';
import { initializeCustomTheme, applyCustomTheme, removeCustomTheme, getCurrentCustomTheme } from '../hooks/useTheme.js';
import { T } from '../config/terminology.js';
import HolidayEffectsOverlay from '../components/effects/HolidayEffectsOverlay.jsx';
import { lazyComponent, ViewLoading } from '../utils/lazyComponent.jsx';
import { nodeQuery } from '../utils/people.js';

// Screens and modals other than the wave list load when first shown (v2.107.0).
const PeopleView = lazyComponent(() => import('./PeopleView.jsx'), { fallback: ViewLoading });
const CalendarView = lazyComponent(() => import('./CalendarView.jsx'), { fallback: ViewLoading });
const ProfileSettings = lazyComponent(() => import('../components/profile/ProfileSettings.jsx'), { fallback: ViewLoading });
const VideoFeedView = lazyComponent(() => import('../components/feed/VideoFeedView.jsx'), { fallback: ViewLoading });
const CommunityPanel = lazyComponent(() => import('../components/communities/CommunityPanel.jsx'));
const OwnershipOffers = lazyComponent(() => import('../components/communities/OwnershipOffers.jsx'));
const WatchPartyPlayer = lazyComponent(() => import('../components/media/WatchPartyPlayer.jsx'));
const NewWaveModal = lazyComponent(() => import('../components/waves/NewWaveModal.jsx'), { renderIf: (p) => p.isOpen });
const UserProfileModal = lazyComponent(() => import('../components/profile/UserProfileModal.jsx'), { renderIf: (p) => p.isOpen });

// Loaded on demand with LiveKit — see CallModal in WaveView (v2.106.0).
const DockedCallWindow = React.lazy(() => import('../components/calls/DockedCallWindow.jsx'));

function MainApp({ sharePingId }) {
  const { user, token, logout, updateUser } = useAuth();
  const { fetchAPI } = useAPI();
  const e2ee = useE2EE();
  const e2eeRef = useRef(e2ee);
  e2eeRef.current = e2ee;
  const [toast, setToast] = useState(null);
  const [forceWaveEncryption, setForceWaveEncryption] = useState(false);

  // Global voice call hook for docked call window (v2.6.1)
  const globalVoiceCall = useVoiceCall(null);
  // For the WebSocket handler, which must not be rebuilt on every call update.
  const globalVoiceCallRef = useRef(globalVoiceCall);
  globalVoiceCallRef.current = globalVoiceCall;

  // Check if this is a pop-out call window
  const urlParams = new URLSearchParams(window.location.search);
  const isPopoutWindow = urlParams.get('popout') === 'true';
  const popoutCallWaveId = urlParams.get('call');

  const [activeView, setActiveView] = useState('waves');
  // Instance feature flags (v2.65.0) — public endpoint, no auth needed. Defaults to
  // everything enabled so a fetch failure never hides working features.
  // v2.107.0: the last flags this node sent are remembered per origin, so
  // feature-gated parts of the app (communities, crawl bar, calendar) start
  // without waiting a round trip for /instance-config. The network copy
  // replaces them the moment it arrives; a flag an admin just changed is at
  // worst one launch stale, and the server enforces every flag regardless.
  const cachedFeatures = useMemo(() => {
    try { return JSON.parse(localStorage.getItem('farhold_instance_features')) || null; } catch { return null; }
  }, []);
  const [instanceFeatures, setInstanceFeatures] = useState(() => cachedFeatures || {});
  // Feature flags arrive over the network, so for the first moment of the app's
  // life every flag reads as "not disabled". Anything that would hit a
  // feature-gated endpoint has to wait for this rather than fire and take a 403.
  const [instanceFeaturesLoaded, setInstanceFeaturesLoaded] = useState(() => !!cachedFeatures);
  // Bumped to re-read the flags after an admin changes them (v2.118.1).
  const [instanceConfigVersion, setInstanceConfigVersion] = useState(0);
  const [apiConnected, setApiConnected] = useState(false);
  const [waves, setWaves] = useState([]);
  const [contacts, setContacts] = useState([]);
  const [groups, setGroups] = useState([]);
  // Tab system (v2.35.0) — replaces single selectedWave
  const MAX_TABS = 10;
  const [openTabs, setOpenTabs] = useState([]);       // [{ id, waveId, title }]
  const [activeTabId, setActiveTabId] = useState(null);
  const [previewWaveId, setPreviewWaveId] = useState(null); // wave viewed without a tab (default navigation mode)
  const tabIdCounter = useRef(0);

  // Derived for backward compatibility
  const activeTab = openTabs.find(t => t.id === activeTabId) || null;
  const previewWave = previewWaveId ? (waves.find(w => w.id === previewWaveId) || { id: previewWaveId }) : null;
  const selectedWave = activeTab
    ? { id: activeTab.waveId, title: activeTab.title, privacy: activeTab.privacy }
    : previewWave;

  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [scrollToMessageId, setScrollToMessageId] = useState(null); // Ping to scroll to after wave loads
  const [focusStack, setFocusStack] = useState([]); // Array of { waveId, pingId, ping } for Focus View navigation
  const [showNewWave, setShowNewWave] = useState(false);
  // Where a new wave was started FROM, when it was started from a group header
  // rather than the generic button: { channelId } or { categoryId }, plus a
  // label so the modal can say where it is about to put it.
  const [newWaveContainer, setNewWaveContainer] = useState(null);
  const [showArchived, setShowArchived] = useState(false);
  const [showSearch, setShowSearch] = useState(false);
  const [waveReloadTrigger, setWaveReloadTrigger] = useState(0); // Increment to trigger WaveView reload
  const [typingUsers, setTypingUsers] = useState({}); // { waveId: { userId: { name, timestamp } } }
  const [contactRequests, setContactRequests] = useState([]); // Received contact requests
  const [sentContactRequests, setSentContactRequests] = useState([]); // Sent contact requests
  const [groupInvitations, setGroupInvitations] = useState([]); // Received group invitations
  // Invitations into other people's waves (v2.130.0): nothing of the wave is
  // readable until one is accepted.
  const [waveInvitations, setWaveInvitations] = useState([]);
  const loadWaveInvitationsRef = useRef(null);
  const loadBlockedMutedUsersRef = useRef(null);
  const [blockedUsers, setBlockedUsers] = useState([]); // Users blocked by current user
  const [mutedUsers, setMutedUsers] = useState([]); // Users muted by current user
  const [profileOf, setProfileOf] = useState(null); // whose profile is open: { id, nodeName }
  const showProfile = useCallback((id, nodeName = null) => setProfileOf(id ? { id, nodeName: nodeName || null } : null), []);
  const [federationEnabled, setFederationEnabled] = useState(false); // Whether federation is enabled on server
  const [federationRequestsRefresh, setFederationRequestsRefresh] = useState(0); // Increment to refresh federation requests
  const [notificationRefreshTrigger, setNotificationRefreshTrigger] = useState(0); // Increment to refresh notifications
  const [waveNotifications, setWaveNotifications] = useState({}); // Notification counts/types by wave ID
  const [activeCalls, setActiveCalls] = useState({}); // Active calls by wave ID: { waveId: { participantCount, participants } }
  // Direct calls (v2.145.0): bumped when one changes, so the history reloads.
  const [callsVersion, setCallsVersion] = useState(0);
  const [missedCalls, setMissedCalls] = useState(0);
  // The tab People opens on: CALLS after a missed call (/?calls=1).
  const [peopleTab, setPeopleTab] = useState(null);
  const [selectedAlert, setSelectedAlert] = useState(null); // Alert to show in detail modal
  const [footerTagline, setFooterTagline] = useState(getRandomTagline()); // Rotating Firefly tagline
  const [waveCategories, setWaveCategories] = useState([]); // User's wave categories (v2.2.0)
  const [categoriesLoaded, setCategoriesLoaded] = useState(false);
  const [categoryManagementOpen, setCategoryManagementOpen] = useState(false); // Category management modal (v2.2.0)
  const [activeWatchParties, setActiveWatchParties] = useState({}); // Active watch parties by wave ID (v2.14.0)
  const [watchPartyPlayer, setWatchPartyPlayer] = useState(null); // { waveId, partyId } for open player (v2.14.0)
  const [activeThread, setActiveThread] = useState(null); // { waveId, rootMessage } for thread panel (v2.38.0)
  const [moveSource, setMoveSource] = useState(null); // { messageId, waveId, preview } for move mode (v2.39.0)
  const [showGhostProtocol, setShowGhostProtocol] = useState(false); // Ghost Protocol modal (v2.27.0)
  const [ghostMode, setGhostMode] = useState(false); // Showing hidden waves (v2.27.0)
  const [ghostHasPin, setGhostHasPin] = useState(false); // Whether user has set a ghost PIN (v2.27.0)
  const [notifPrefs, setNotifPrefs] = useState(null); // Notification preferences (v2.32.0)
  const notifPrefsRef = useRef(null); // Ref for WebSocket handler to avoid stale closure
  const [calendarReminders, setCalendarReminders] = useState([]); // Persistent calendar reminder alerts (v2.47.0)
  const typingTimeoutsRef = useRef({});
  const notifSyncRef = useRef(null);
  const selectedWaveRef = useRef(null);
  const { width, isMobile, isTablet, isDesktop, hasMeasured } = useWindowSize();
  const isElectronMac = window.electronAPI?.platform === 'darwin';

  // Keyboard shortcut: Ctrl+B / Cmd+B to toggle sidebar (desktop only)
  useEffect(() => {
    const handleKeyDown = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'b' && !isMobile) {
        e.preventDefault();
        setSidebarCollapsed(prev => !prev);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isMobile]);

  // Keep selectedWaveRef fresh for notification sync
  useEffect(() => { selectedWaveRef.current = selectedWave; }, [selectedWave]);

  // Notification polling sync — catches missed notifications when push is unreliable
  useEffect(() => {
    if (!token) return;
    const sync = new NotificationSync({
      token,
      getCurrentWaveId: () => selectedWaveRef.current?.id,
      onNotificationsReceived: () => {
        fetchAPI('/notifications/by-wave').then(result => {
          setWaveNotifications(result.countsByWave || {});
        }).catch(() => {});
      },
      onRefreshBell: () => setNotificationRefreshTrigger(prev => prev + 1),
    });
    sync.start();
    notifSyncRef.current = sync;
    return () => { sync.stop(); notifSyncRef.current = null; };
  }, [token]);

  // Calculate font scale from user preferences
  const fontSizePreference = user?.preferences?.fontSize || 'medium';
  const fontScale = FONT_SIZES[fontSizePreference]?.multiplier || 1;

  // The desktop header needs ~945px to lay out at the default font, and every
  // piece of it (nav labels, status pips, username) is rem-sized — so at
  // FONT SIZE X-Large it wants ~1229px. A narrower window used to push the
  // notification bell and username off the right edge with no way to reach
  // them. Divide by fontScale to measure the window in font-independent units,
  // then shed the least useful pieces first.
  const headerRoom = width / fontScale;
  const tightHeader = !isMobile && headerRoom < 980;      // drop pips, tighten nav
  const veryTightHeader = !isMobile && headerRoom < 800;  // also drop the username
  // Below ~680 even the stripped-down single row can't hold the nav (it needs
  // ~375), so give the nav a full-width second line rather than clipping it.
  const wrapHeader = !isMobile && headerRoom < 680;

  // Apply font scaling to the root HTML element so rem units scale properly
  // Private attachments (v2.104.0): an <img> cannot send an Authorization
  // header, so the browser needs a short-lived cookie before any gated file
  // will load. Mint it as soon as we have a session, and drop it on the way
  // out — a signed-out browser should not keep reading private waves.
  useEffect(() => {
    if (!token) return undefined;
    startAttachmentSession();
    return () => stopAttachmentSession();
  }, [token]);

  useEffect(() => {
    document.documentElement.style.fontSize = `${fontScale * 100}%`;
    return () => {
      document.documentElement.style.fontSize = '100%';
    };
  }, [fontScale]);

  // App font (v2.63.0): the chosen font applies across the whole UI. Sets
  // --app-font (used by ping text + composer directly) and data-app-font on the
  // root, which drives the whole-UI override rule in index.html. Terminal is the
  // default and leaves the interface untouched.
  const messageFont = user?.preferences?.messageFont || DEFAULT_MESSAGE_FONT;
  useEffect(() => {
    const key = MESSAGE_FONTS[messageFont] ? messageFont : DEFAULT_MESSAGE_FONT;
    document.documentElement.style.setProperty('--app-font', MESSAGE_FONTS[key].stack);
    document.documentElement.setAttribute('data-app-font', key);
    return () => {
      document.documentElement.style.setProperty('--app-font', MESSAGE_FONTS[DEFAULT_MESSAGE_FONT].stack);
      document.documentElement.setAttribute('data-app-font', DEFAULT_MESSAGE_FONT);
    };
  }, [messageFont]);

  // Apply theme to document root and persist to localStorage
  // v2.11.0: Added custom theme support
  useEffect(() => {
    const theme = user?.preferences?.theme || 'serenity';

    // Check if it's a custom theme (preference starts with "custom-")
    const isCustom = theme.startsWith('custom-');

    if (isCustom) {
      // Extract raw theme ID (remove "custom-" prefix)
      const rawThemeId = theme.replace('custom-', '');

      // Try to get custom theme from localStorage first
      const cachedTheme = getCurrentCustomTheme();
      if (cachedTheme && cachedTheme.id === rawThemeId) {
        applyCustomTheme(cachedTheme);
      } else {
        // Fetch from server if not cached
        fetchAPI(`/themes/${rawThemeId}`).then(themeData => {
          if (themeData && !themeData.error) {
            applyCustomTheme(themeData);
          } else {
            // Fallback to serenity if custom theme not found
            removeCustomTheme('serenity');
          }
        }).catch(() => {
          removeCustomTheme('serenity');
        });
      }
      // Note: applyCustomTheme handles storage.setTheme internally
    } else {
      // Built-in theme - just set the data-theme attribute
      removeCustomTheme(theme); // This clears any custom theme styles and sets the built-in theme
      // Only save to dedicated storage when we have actual user data
      if (user?.preferences?.theme) {
        storage.setTheme(theme);
      }
    }
  }, [user?.preferences?.theme, fetchAPI]);

  // PWA Badge and Tab Notifications - update based on unread count
  useEffect(() => {
    const totalUnread = waves.reduce((sum, w) => sum + (w.unread_count || 0), 0);

    // Debug: Log unread counts per wave
    if (waves.length > 0) {
      const wavesWithUnread = waves.filter(w => w.unread_count > 0);
      console.log(`[Badge] Total unread: ${totalUnread} across ${waves.length} waves (${wavesWithUnread.length} with unread)`);
      if (wavesWithUnread.length > 0 && wavesWithUnread.length <= 5) {
        wavesWithUnread.forEach(w => console.log(`  - "${w.title}": ${w.unread_count} unread`));
      }
    }

    // Update PWA app badge (shows on installed app icon)
    updateAppBadge(totalUnread);

    // Update document title with unread count
    updateDocumentTitle(totalUnread);

    // Handle favicon flashing based on visibility
    const handleVisibilityChange = () => {
      if (document.hidden && totalUnread > 0) {
        startFaviconFlash();
      } else {
        stopFaviconFlash();
      }
    };

    // Initial check
    handleVisibilityChange();

    // Listen for visibility changes
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      stopFaviconFlash();
    };
  }, [waves]);

  // Handle shared ping URL parameter - navigate to the wave containing the ping
  const shareHandledRef = useRef(false);
  useEffect(() => {
    if (sharePingId && user && !shareHandledRef.current) {
      shareHandledRef.current = true; // Prevent duplicate handling
      console.log('[Share] Handling shared ping:', sharePingId);

      // Signed in: the server names the wave only to someone who can read it (v2.185.3).
      fetchAPI(`/share/${encodeURIComponent(sharePingId)}`)
        .then(data => {
          console.log('[Share] API response:', data);
          if (data.wave?.id) {
            // Navigate to the wave and scroll to the ping
            console.log('[Share] Navigating to wave:', data.wave.id);
            openWaveTab({ id: data.wave.id, title: data.wave.title });
            setScrollToMessageId(sharePingId);
            setActiveView('waves');
            // Clear the URL (works for both /?share=x and /share/x formats)
            if (window.location.pathname !== '/' || window.location.search) {
              window.history.replaceState({}, '', '/');
            }
          } else if (data.error) {
            setToast({ message: data.error, type: 'error' });
          } else {
            setToast({ message: `Could not load shared ${T.ping}`, type: 'error' });
          }
        })
        .catch((err) => {
          console.error('[Share] Error:', err);
          setToast({ message: `Could not find shared ${T.ping}`, type: 'error' });
        });
    }
  }, [sharePingId, user]);

  const showToastMsg = useCallback((message, type, options) => setToast({ message, type, ...(typeof options === 'object' ? options : { duration: options }) }), []);

  // ============ TAB MANAGEMENT (v2.35.0) ============

  const openWaveTab = useCallback((wave, { background = false } = {}) => {
    if (!wave?.id) return;

    setOpenTabs(prev => {
      // Check if wave is already open
      const existing = prev.find(t => t.waveId === wave.id);
      if (existing) {
        if (!background) {
          setActiveTabId(existing.id);
          setPreviewWaveId(null);
          setFocusStack([]);
        }
        return prev;
      }

      // Create new tab
      tabIdCounter.current += 1;
      const newTab = { id: `tab-${tabIdCounter.current}`, waveId: wave.id, title: wave.title || '', privacy: wave.privacy || 'private' };
      if (!background) {
        setActiveTabId(newTab.id);
        setPreviewWaveId(null);
        setFocusStack([]);
      }

      // At limit: silently cycle out the oldest non-active tab
      if (prev.length >= MAX_TABS) {
        const oldest = prev.find(t => t.id !== activeTabId) || prev[0];
        return [...prev.filter(t => t.id !== oldest.id), newTab];
      }

      return [...prev, newTab];
    });
  }, [activeTabId]);

  // Select a wave for viewing without opening a tab (default navigation).
  // Switches to the existing tab if the wave is already tabbed.
  const selectWave = useCallback((wave, opts = {}) => {
    if (!wave?.id) return;
    const existing = openTabs.find(t => t.waveId === wave.id);
    if (existing) {
      if (!opts.background) {
        setActiveTabId(existing.id);
        setPreviewWaveId(null);
        setFocusStack([]);
        setActiveThread(null);
      }
      return;
    }
    setPreviewWaveId(wave.id);
    setActiveTabId(null);
    setFocusStack([]);
    setActiveThread(null);
  }, [openTabs]);

  const closeTab = useCallback((tabId) => {
    setOpenTabs(prev => {
      const idx = prev.findIndex(t => t.id === tabId);
      if (idx === -1) return prev;

      const next = prev.filter(t => t.id !== tabId);

      // If closing the active tab, activate an adjacent one
      if (tabId === activeTabId) {
        if (next.length > 0) {
          // Prefer the tab to the right, then left
          const newIdx = Math.min(idx, next.length - 1);
          setActiveTabId(next[newIdx].id);
        } else {
          setActiveTabId(null);
        }
        setFocusStack([]);
      }

      return next;
    });
  }, [activeTabId]);

  const switchTab = useCallback((tabId) => {
    setActiveTabId(tabId);
    setPreviewWaveId(null);
    setFocusStack([]);
    setActiveThread(null);
  }, []);

  // Debounced loadWaves to prevent multiple simultaneous API calls
  const loadWavesTimerRef = useRef(null);
  const loadWavesInProgressRef = useRef(false);
  const networkListRef = useRef(null); // which list (archived or not) has loaded from the network

  // Auto-select wave for popout call windows
  useEffect(() => {
    if (isPopoutWindow && popoutCallWaveId && waves.length > 0 && !selectedWave) {
      const targetWave = waves.find(w => w.id === popoutCallWaveId);
      if (targetWave) {
        console.log('📞 Pop-out call window: Auto-selecting wave', targetWave.title);
        openWaveTab(targetWave);
      }
    }
  }, [isPopoutWindow, popoutCallWaveId, waves, selectedWave]);

  // The list on screen is of hidden waves: a refresh asks for those again, and
  // never keeps them on the device (v2.185.10; it put the ordinary list back).
  const ghostModeRef = useRef(false);
  const loadWaves = useCallback(async () => {
    // Clear any pending debounced call
    if (loadWavesTimerRef.current) {
      clearTimeout(loadWavesTimerRef.current);
      loadWavesTimerRef.current = null;
    }

    // If already loading, debounce this call
    if (loadWavesInProgressRef.current) {
      console.log('🔄 loadWaves already in progress, debouncing...');
      loadWavesTimerRef.current = setTimeout(loadWaves, 300);
      return;
    }

    console.log('🔄 loadWaves called, fetching waves...');
    loadWavesInProgressRef.current = true;

    // The network request starts first; the cached list fills the screen while
    // it is in flight.
    let settled = false;
    const ghost = ghostModeRef.current;
    const request = fetchAPI(ghost ? '/waves?hidden=true' : `/waves?archived=${showArchived}`).finally(() => { settled = true; });
    request.catch(() => {}); // handled below; this only stops an early rejection being reported as unhandled

    // Show the saved list immediately, however old (v2.106.0). This used to
    // happen only once the app had decided the connection was slow, which on a
    // congested network it often had not — so the list waited on the network
    // anyway. Only before this view's first network load, though: a refresh of
    // a live list must never flash back to an older copy.
    if (!ghost && networkListRef.current !== showArchived) {
      try {
        const cached = await getCachedWaveList(showArchived, user?.id);
        if (cached && cached.waves.length > 0 && !settled) {
          console.log('🔄 [Cache] Showing saved waves while fetching fresh data...');
          setWaves(cached.waves);
        }
      } catch (cacheError) {
        console.warn('🔄 [Cache] Failed to load cached waves:', cacheError);
      }
    }

    try {
      const data = await request;
      console.log('🔄 loadWaves received', data.length, 'waves');
      // Log unread counts for debugging
      const wavesWithUnread = data.filter(w => w.unread_count > 0);
      if (wavesWithUnread.length > 0) {
        console.log('🔄 Waves with unread:', wavesWithUnread.map(w => `"${w.title}": ${w.unread_count}`).join(', '));
      }
      if (ghost !== ghostModeRef.current) return; // entered or left meanwhile
      setWaves(data);
      setApiConnected(true);
      if (ghost) return;
      networkListRef.current = showArchived;

      // Cache the fresh data for next time (v2.10.0)
      try {
        cacheWaveList(data, showArchived, user?.id);
      } catch (cacheError) {
        console.warn('🔄 [Cache] Failed to cache waves:', cacheError);
      }
    } catch (err) {
      console.error('loadWaves failed:', err);
      if (ghost && err.code === 'GHOST_LOCKED') {
        ghostModeRef.current = false;
        setGhostMode(false);
        setWaves([]);
        loadWavesTimerRef.current = setTimeout(loadWaves, 0);
        return;
      }
      setApiConnected(false);
    } finally {
      loadWavesInProgressRef.current = false;
    }
  }, [fetchAPI, showArchived, user?.id]);

  // Community channels this person belongs to (v2.99.0). Flattened across their
  // communities, because the wave list shows them as sibling groups rather than
  // nested under a community — nesting is what made the first version of this
  // feel like a separate application.
  const [communityChannels, setCommunityChannels] = useState([]);
  // Every Community this person is in, in their order (v2.125.0), including
  // ones with no channels yet: { id, name, logoUrl }.
  const [myCommunities, setMyCommunities] = useState([]);
  // Current values for handlers that rearrange both lists at once.
  const communityChannelsRef = useRef(communityChannels);
  communityChannelsRef.current = communityChannels;
  const myCommunitiesRef = useRef(myCommunities);
  myCommunitiesRef.current = myCommunities;
  const [communitiesLoaded, setCommunitiesLoaded] = useState(false);
  const [communityPanelFor, setCommunityPanelFor] = useState(null); // null | { communityId, focus }

  // Shown from the device's copy first (v2.107.0), then refreshed below.
  const channelsFromNetworkRef = useRef(false);
  useEffect(() => {
    let cancelled = false;
    getCachedCommunityChannels(user?.id).then(cached => {
      if (!cancelled && cached && !channelsFromNetworkRef.current) setCommunityChannels(cached);
    });
    getCachedCommunities(user?.id).then(cached => {
      if (!cancelled && cached && !channelsFromNetworkRef.current) setMyCommunities(cached);
    });
    return () => { cancelled = true; };
  }, [user?.id]);

  const loadCommunityChannels = useCallback(async () => {
    // Until the flags are known, leave whatever is on screen (the saved list).
    if (!instanceFeaturesLoaded) return;
    if (!instanceFeatures.communities) {
      channelsFromNetworkRef.current = true;
      setCommunityChannels([]);
      setMyCommunities([]);
      setCommunitiesLoaded(true);
      cacheCommunityChannels([], user?.id, []);
      return;
    }
    try {
      const mine = await fetchAPI('/communities/mine');
      let complete = true;
      const lists = await Promise.all((mine.communities || []).map(async c => {
        try {
          const res = await fetchAPI(`/communities/${c.id}/channels`);
          return (res.channels || []).map(ch => ({
            id: ch.id, name: ch.name, communityId: c.id, communityName: c.name, type: ch.type || 'text',
            stage: Boolean(ch.stage),
            // Who may arrange what (v2.121.0): the waves in this channel, and
            // the Community's channels.
            canManage: ch.canManage === true,
            canManageChannels: res.canManageChannels === true,
          }));
        } catch { complete = false; return []; }
      }));
      // A partial answer must not replace a whole one, on screen or in the cache.
      if (!complete) return;
      const channels = lists.flat();
      const communities = (mine.communities || []).map(c => ({ id: c.id, name: c.name, logoUrl: c.logo_url || null }));
      channelsFromNetworkRef.current = true;
      setCommunityChannels(channels);
      setMyCommunities(communities);
      setCommunitiesLoaded(true);
      cacheCommunityChannels(channels, user?.id, communities);
    } catch {
      // A transient failure keeps what is shown — the saved list, or nothing.
      // It must never break the wave list.
    }
  }, [fetchAPI, instanceFeatures.communities, instanceFeaturesLoaded, user?.id]);

  useEffect(() => { loadCommunityChannels(); }, [loadCommunityChannels]);
  // For the socket handler, which is defined with its own dependencies.
  const loadCommunityChannelsRef = useRef(null);
  loadCommunityChannelsRef.current = loadCommunityChannels;

  /**
   * The Community or category open in its own panel (v2.125.0):
   * { kind: 'community' | 'category', id } or null for the home panel.
   *
   * Navigation state, not a preference, so nothing goes to the server. It is
   * remembered on this device so reopening the app returns to it; storage can
   * be unavailable, so every access is wrapped and failure means "home".
   */
  const openContainerKey = user?.id ? `farhold_open_container:${user.id}` : null;
  const [openContainer, setOpenContainerState] = useState(() => {
    try {
      const saved = openContainerKey && JSON.parse(localStorage.getItem(openContainerKey) || 'null');
      return saved && (saved.kind === 'community' || saved.kind === 'category') && typeof saved.id === 'string' ? saved : null;
    } catch { return null; }
  });
  const setOpenContainer = useCallback((next) => {
    setOpenContainerState(next);
    try {
      if (!openContainerKey) return;
      if (next) localStorage.setItem(openContainerKey, JSON.stringify(next));
      else localStorage.removeItem(openContainerKey);
    } catch { /* private mode: it just isn't remembered */ }
  }, [openContainerKey]);

  // Something that is no longer there closes its panel: you left or were
  // removed from the Community, it closed, the feature was switched off, or
  // the category was deleted. Only judged once the real lists have arrived,
  // so a slow start never throws you out of where you were.
  useEffect(() => {
    if (!openContainer) return;
    if (openContainer.kind === 'community' && communitiesLoaded
        && (!instanceFeatures.communities || !myCommunities.some(c => c.id === openContainer.id))) {
      setOpenContainer(null);
    }
    if (openContainer.kind === 'category' && categoriesLoaded && openContainer.id !== UNCATEGORIZED_ID
        && !waveCategories.some(c => c.id === openContainer.id)) {
      setOpenContainer(null);
    }
  }, [openContainer, communitiesLoaded, myCommunities, instanceFeatures.communities, categoriesLoaded, waveCategories, setOpenContainer]);

  // Opening a channel wave from anywhere (a notification, search, a pinned
  // row, a link) opens its Community, so on a phone "back" lands among its
  // channels. A wave tile on the rail is the exception: it opens the wave and
  // leaves the panel where it was.
  const keepPanelRef = useRef(false);
  useEffect(() => {
    if (keepPanelRef.current) { keepPanelRef.current = false; return; }
    const id = selectedWave?.id;
    if (!id) return;
    const channelId = waves.find(w => w.id === id)?.channelId || selectedWave.channelId;
    const channel = channelId && communityChannels.find(ch => ch.id === channelId);
    if (channel && !(openContainer?.kind === 'community' && openContainer.id === channel.communityId)) {
      setOpenContainer({ kind: 'community', id: channel.communityId });
    }
    // Only when the open wave changes; re-reading the lists must not re-open a
    // Community someone has just left with ‹.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedWave?.id]);

  const openContainerValid = Boolean(openContainer) && (
    openContainer.kind === 'community'
      ? instanceFeatures.communities === true && myCommunities.some(c => c.id === openContainer.id)
      : openContainer.id === UNCATEGORIZED_ID || waveCategories.some(c => c.id === openContainer.id));


  // ----- Voice channels (v2.118.0) -----
  // Who is in each voice channel, by channel id. Loaded per Community when the
  // socket (re)connects, then kept current by `voice_presence` pushes.
  const voiceEnabled = instanceFeatures.communities === true && instanceFeatures.voiceChannels === true;
  const [voicePresence, setVoicePresence] = useState({});

  // What the desktop rail shows (v2.125.0), filed the same way the list files it.
  const railData = useMemo(() => {
    const sorted = [...waves].sort(byPersonalOrder);
    const g = groupWaves(sorted, waveCategories, communityChannels);
    const communityUnread = {}, communityVoice = {};
    for (const c of myCommunities) {
      const chs = communityChannels.filter(ch => ch.communityId === c.id);
      communityUnread[c.id] = unreadOf(chs.flatMap(ch => g.allByChannel[ch.id] || []), waveNotifications);
      communityVoice[c.id] = chs.some(ch => ch.type === 'voice' && (voicePresence?.[ch.id] || []).length > 0);
    }
    const categoryUnread = { [UNCATEGORIZED_ID]: unreadOf(g.uncategorized, waveNotifications) };
    for (const cat of waveCategories) categoryUnread[cat.id] = unreadOf(g.categorized[cat.id] || [], waveNotifications);
    return {
      communityUnread, communityVoice, categoryUnread,
      pinned: g.pinned, uncategorized: g.uncategorized,
      looseWaves: waveCategories.length === 0 ? g.uncategorized : null,
    };
  }, [waves, waveCategories, communityChannels, myCommunities, waveNotifications, voicePresence]);

  // On a phone, back from a Community's panel goes home (v2.125.0). Armed only
  // once the panel is on screen without a wave over it: a wave pushes its own
  // back entry, and ours must sit beneath it, not above.
  //
  // The Community page (v2.180.0) also stacks above it, so opening that page
  // leaves this armed. Disarming there dropped the panel's entry in the same
  // moment the page pushed its own, and the page took that pop for back and
  // closed at once.
  const [panelBackArmed, setPanelBackArmed] = useState(false);
  useEffect(() => {
    if (!isMobile || !openContainerValid || (activeView !== 'waves' && activeView !== 'community')) setPanelBackArmed(false);
    else if (!selectedWave) setPanelBackArmed(true);
  }, [isMobile, openContainerValid, activeView, selectedWave]);
  useSystemBack(panelBackArmed, () => setOpenContainer(null), { marker: 'cortex-panel' });

  // Managing Communities is a page (v2.180.0), shown in place of the current
  // view like Settings, not a popup over it. ← BACK and the system back return
  // to the view it was opened from; any other navigation simply leaves it.
  const communityReturnRef = useRef('waves');
  const openCommunityPage = useCallback((communityId, focus) => {
    setActiveView(v => { if (v !== 'community') communityReturnRef.current = v; return 'community'; });
    setCommunityPanelFor({ communityId, focus });
  }, []);
  const closeCommunityPage = useCallback(() => {
    setCommunityPanelFor(null);
    setActiveView(v => (v === 'community' ? communityReturnRef.current || 'waves' : v));
  }, []);
  useEffect(() => { if (activeView !== 'community') setCommunityPanelFor(null); }, [activeView]);
  useSystemBack(activeView === 'community' && !!communityPanelFor, closeCommunityPage, { marker: 'cortex-community' });
  // channel id → whether it is a stage (v2.119.0). Pushed with presence, so a
  // channel switched to a stage changes for everyone without a reload.
  const [voiceStage, setVoiceStage] = useState({});
  const voiceCommunityIds = useMemo(() => [...new Set(
    communityChannels.filter(ch => ch.type === 'voice').map(ch => ch.communityId)
  )], [communityChannels]);

  const loadVoicePresence = useCallback(async () => {
    if (!voiceEnabled || !voiceCommunityIds.length) return;
    const results = await Promise.all(voiceCommunityIds.map(id =>
      fetchAPI(`/communities/${id}/voice`).catch(() => null)));
    setVoicePresence(prev => {
      const next = { ...prev };
      for (const r of results) if (r) Object.assign(next, r.channels || {});
      return next;
    });
    setVoiceStage(prev => {
      const next = { ...prev };
      for (const r of results) if (r) Object.assign(next, r.stages || {});
      return next;
    });
  }, [fetchAPI, voiceEnabled, voiceCommunityIds]);

  const handleJoinVoice = useCallback(async (channel) => {
    if (globalVoiceCall.voiceChannel?.channelId === channel.id) return;
    const result = await globalVoiceCall.joinVoiceChannel({
      communityId: channel.communityId, channelId: channel.id, name: channel.name,
    });
    if (result?.error) showToastMsg(result.error, 'error');
  }, [globalVoiceCall, showToastMsg]);

  const handleModerateVoice = useCallback(async (channel, participant, action) => {
    const base = `/communities/${channel.communityId}/channels/${channel.id}/voice/participants/${encodeURIComponent(participant.userId)}`;
    try {
      if (action === 'mute') {
        await fetchAPI(`${base}/mute`, { method: 'POST' });
        showToastMsg(`${participant.displayName || 'They'} muted`, 'success');
      } else if (action === 'disconnect') {
        await fetchAPI(base, { method: 'DELETE' });
        showToastMsg(`${participant.displayName || 'They'} disconnected`, 'success');
      } else if (action === 'speaker' || action === 'audience') {
        await fetchAPI(`${base}/speaker`, { method: 'POST', body: { speaker: action === 'speaker' } });
        showToastMsg(action === 'speaker'
          ? `${participant.displayName || 'They'} can speak now`
          : `${participant.displayName || 'They'} moved to the audience`, 'success');
      } else if (action?.moveTo) {
        await fetchAPI(`${base}/move`, { method: 'POST', body: { channelId: action.moveTo.id } });
        showToastMsg(`${participant.displayName || 'They'} moved to 🔊 ${action.moveTo.name}`, 'success');
      }
    } catch (err) {
      showToastMsg(err?.data?.error || 'That did not work', 'error');
    }
  }, [fetchAPI, showToastMsg]);

  // The server ended our voice connection: say so, once.
  useEffect(() => {
    if (!globalVoiceCall.endedBy) return;
    if (globalVoiceCall.endedBy === 'unsupported') {
      showToastMsg(globalVoiceCall.error || 'This browser cannot join encrypted voice channels', 'error');
    } else {
      showToastMsg(globalVoiceCall.endedBy === 'closed'
        ? 'The voice channel was closed'
        : 'You were disconnected from the voice channel', 'info');
    }
    globalVoiceCall.clearEndedBy();
  }, [globalVoiceCall.endedBy, globalVoiceCall, showToastMsg]);

  /**
   * File a wave into a channel, or out of one with `channel = null`.
   *
   * Changes only where the wave is LISTED. Nothing about who can read it moves,
   * which is why this can live on the ordinary row menu next to "move to
   * category" rather than behind a ceremony of its own.
   */
  const handleWaveFile = useCallback(async (wave, channel) => {
    const target = channel || communityChannels.find(c => c.id === wave.channelId);
    if (!target) return;
    const path = `/communities/${target.communityId}/channels/${target.id}/waves/${wave.id}`;
    // v2.140.0: out of its channel a public wave is kept to its people.
    if (!channel && wave.privacy === 'public' && !window.confirm(
      `Remove this ${T.wave} from #${target.name}?\n\nOnly the people who have been in it keep it. Everyone else in #${target.name} loses it.`)) return;
    try {
      await fetchAPI(path, { method: channel ? 'PUT' : 'DELETE' });
      showToastMsg(channel
        ? `Moved to #${channel.name}`
        : `Removed from #${target.name}`, 'success');
      loadWaves();
    } catch (err) {
      // v2.135.1: people in it who can't see the channel. The community's owners
      // and admins may file it anyway and invite them to join.
      if (channel && err?.code === 'OUTSIDERS_IN_WAVE' && err?.data?.canInvite) {
        const { count, waitsForThem } = err.data;
        const n = count === 1 ? 'person' : `${count} people`;
        const ok = window.confirm(waitsForThem
          ? `${count} ${count === 1 ? 'person' : 'people'} in this ${T.wave} can't see #${channel.name}.\n\nFile it anyway and invite the ${n} to join the community? Nobody loses it: it waits for review in #${channel.name} until they have all joined, then it is theirs in the channel.`
          : `${count} ${count === 1 ? 'person' : 'people'} in this ${T.wave} can't see #${channel.name}.\n\nFile it anyway and invite the ${n} to join the community? Until they join, they can't see it.`);
        if (!ok) return;
        try {
          const res = await fetchAPI(path, { method: 'PUT', body: { inviteOutsiders: true } });
          showToastMsg(`Moved to #${channel.name}. ${res.invited ? `${res.invited} invited to join.` : 'They were already invited.'}${res.review ? ` It waits for review until they join.` : ''}`, 'success');
          loadWaves();
        } catch (err2) {
          showToastMsg(err2?.data?.error || `Could not move that ${T.wave}`, 'error');
        }
        return;
      }
      showToastMsg(err?.data?.error || `Could not move that ${T.wave}`, 'error');
    }
  }, [fetchAPI, communityChannels, showToastMsg, loadWaves]);

  // Load wave categories (v2.2.0)
  const loadCategories = useCallback(async () => {
    console.log('📁 loadCategories called');
    try {
      const data = await fetchAPI('/wave-categories');
      console.log('📁 loadCategories received', data.length, 'categories');
      setWaveCategories(data);
      setCategoriesLoaded(true);
    } catch (err) {
      console.error('loadCategories failed:', err);
    }
  }, [fetchAPI]);

  // Ghost Protocol functions (v2.27.0)
  const checkGhostStatus = useCallback(async () => {
    try {
      const status = await fetchAPI('/user/ghost-status');
      setGhostHasPin(status.hasPin);
    } catch (err) {
      // Ghost status check failed, not critical
    }
  }, [fetchAPI]);

  const handleGhostVerified = useCallback(async () => {
    ghostModeRef.current = true;
    setGhostMode(true);
    try {
      const data = await fetchAPI('/waves?hidden=true');
      setWaves(data);
    } catch (err) {
      showToastMsg(formatError(`Failed to load hidden ${T.waves}`), 'error');
      ghostModeRef.current = false;
      setGhostMode(false);
    }
  }, [fetchAPI]);

  // A hidden wave was opened, or stayed open, without the PIN (v2.185.10).
  const ghostAskRef = useRef(null);
  useEffect(() => {
    const ask = (e) => {
      ghostAskRef.current = e.detail?.done || null;
      checkGhostStatus().then(() => setShowGhostProtocol(true));
    };
    window.addEventListener('cortex:ghost-locked', ask);
    return () => window.removeEventListener('cortex:ghost-locked', ask);
  }, [checkGhostStatus]);
  const answerGhostAsk = (opened) => {
    const done = ghostAskRef.current;
    ghostAskRef.current = null;
    done?.(opened);
    return !!done;
  };

  const handleExitGhostMode = useCallback(() => {
    setGhostMode(false);
    ghostModeRef.current = false;
    loadWaves();
  }, [loadWaves]);

  const handleToggleGhostProtocol = useCallback(async () => {
    if (ghostMode) {
      handleExitGhostMode();
    } else {
      await checkGhostStatus();
      setShowGhostProtocol(true);
    }
  }, [ghostMode, handleExitGhostMode, checkGhostStatus]);

  // Handle category toggle (collapse/expand)
  const handleCategoryToggle = useCallback(async (categoryId, collapsed) => {
    try {
      await fetchAPI(`/wave-categories/${categoryId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: { collapsed },
      });
      // Update local state immediately for responsiveness
      setWaveCategories(prev => prev.map(cat =>
        cat.id === categoryId ? { ...cat, collapsed } : cat
      ));
    } catch (err) {
      console.error('Failed to toggle category:', err);
    }
  }, [fetchAPI]);

  // Handle wave move between categories (drag-and-drop)
  const handleWaveMove = useCallback(async (waveId, categoryId) => {
    try {
      await fetchAPI(`/waves/${waveId}/category`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: { category_id: categoryId },
      });
      // Reload waves to reflect new category
      loadWaves();
      loadCategories();
    } catch (err) {
      console.error('Failed to move wave:', err);
      showToastMsg(formatError(`Failed to move ${T.wave}`), 'error');
    }
  }, [fetchAPI, loadWaves, loadCategories, showToastMsg]);

  // Handle wave pin/unpin
  // v2.84.0 — per-wave mute. Optimistic like pinning: the toggle is a local
  // preference and a failed call is reverted, so the row never lies about state.
  const handleWaveMute = useCallback(async (waveId, muted) => {
    setWaves(prev => prev.map(w => (w.id === waveId ? { ...w, muted } : w)));
    try {
      await fetchAPI(`/waves/${waveId}/mute`, { method: muted ? 'POST' : 'DELETE' });
      showToastMsg(muted ? `Muted — notifications off for this ${T.wave}` : `Unmuted`, 'success');
      return true;
    } catch (err) {
      setWaves(prev => prev.map(w => (w.id === waveId ? { ...w, muted: !muted } : w)));
      showToastMsg(formatError(`Failed to ${muted ? 'mute' : 'unmute'} ${T.wave}`), 'error');
      return false;
    }
  }, [fetchAPI, showToastMsg]);

  const handleWavePin = useCallback(async (waveId, pinned) => {
    try {
      await fetchAPI(`/waves/${waveId}/pin`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: { pinned },
      });
      // Update local state immediately
      setWaves(prev => prev.map(w =>
        w.id === waveId ? { ...w, pinned } : w
      ));
    } catch (err) {
      console.error('Failed to pin/unpin wave:', err);
      showToastMsg(formatError(`Failed to update ${T.wave}`), 'error');
    }
  }, [fetchAPI, showToastMsg]);

  // ----- List order (v2.121.0) -----
  // Each change is applied on screen at once, then saved. Saves run one at a
  // time, in order, so a quick run of taps cannot land out of sequence.
  const lastLocalReorderRef = useRef(0);
  const reorderChainRef = useRef(Promise.resolve());
  const saveOrder = useCallback((request, onFailure) => {
    lastLocalReorderRef.current = Date.now();
    reorderChainRef.current = reorderChainRef.current
      .then(() => request())
      .then(() => { lastLocalReorderRef.current = Date.now(); })
      .catch((err) => {
        showToastMsg(err?.message || 'Could not save that order', 'error');
        lastLocalReorderRef.current = 0;
        onFailure?.();
      });
  }, [showToastMsg]);

  const handleReorderWaves = useCallback((ids) => {
    const at = new Map(ids.map((id, i) => [id, i]));
    setWaves(prev => prev.map(w => ({ ...w, position: at.has(w.id) ? at.get(w.id) : null })));
    saveOrder(() => fetchAPI('/profile/list-order', { method: 'PUT', body: { waves: ids } }), loadWaves);
  }, [fetchAPI, saveOrder, loadWaves]);

  const handleReorderCommunities = useCallback((ids) => {
    const at = new Map(ids.map((id, i) => [id, i]));
    const rank = (id) => at.get(id) ?? Infinity;
    // The Community rows and the rail draw from myCommunities (v2.125.0), so it
    // moves with the channels; before v2.126.0 only the channels did, and the
    // new order showed only after a reload. One cache write for both.
    const channels = communityChannelsRef.current.map((ch, i) => ({ ch, i }))
      .sort((a, b) => rank(a.ch.communityId) - rank(b.ch.communityId) || a.i - b.i)
      .map(({ ch }) => ch);
    const communities = myCommunitiesRef.current.map((c, i) => ({ c, i }))
      .sort((a, b) => rank(a.c.id) - rank(b.c.id) || a.i - b.i)
      .map(({ c }) => c);
    setCommunityChannels(channels);
    setMyCommunities(communities);
    cacheCommunityChannels(channels, user?.id, communities);
    saveOrder(() => fetchAPI('/profile/list-order', { method: 'PUT', body: { communities: ids } }),
      () => loadCommunityChannelsRef.current?.());
  }, [fetchAPI, saveOrder, user?.id]);

  const handleReorderChannels = useCallback((communityId, ids) => {
    const at = new Map(ids.map((id, i) => [id, i]));
    // Only this Community's channels move, within the places they already
    // occupy in the list, so the Communities keep their order.
    setCommunityChannels(prev => {
      const mine = prev.filter(ch => ch.communityId === communityId)
        .sort((a, b) => (at.get(a.id) ?? 1e6) - (at.get(b.id) ?? 1e6));
      let k = 0;
      const next = prev.map(ch => (ch.communityId === communityId ? mine[k++] : ch));
      cacheCommunityChannels(next, user?.id);
      return next;
    });
    saveOrder(() => fetchAPI(`/communities/${communityId}/channel-order`, { method: 'PUT', body: { channelIds: ids } }),
      () => loadCommunityChannelsRef.current?.());
  }, [fetchAPI, saveOrder, user?.id]);

  const handleReorderChannelWaves = useCallback((communityId, channelId, ids) => {
    const at = new Map(ids.map((id, i) => [id, i]));
    setWaves(prev => prev.map(w => w.channelId === channelId
      ? { ...w, channelPosition: at.has(w.id) ? at.get(w.id) : null } : w));
    saveOrder(() => fetchAPI(`/communities/${communityId}/channels/${channelId}/wave-order`, { method: 'PUT', body: { waveIds: ids } }),
      loadWaves);
  }, [fetchAPI, saveOrder, loadWaves]);

  const handleReorderCategories = useCallback((ids) => {
    const at = new Map(ids.map((id, i) => [id, i]));
    setWaveCategories(prev => [...prev].sort((a, b) => (at.get(a.id) ?? 1e6) - (at.get(b.id) ?? 1e6)));
    saveOrder(() => fetchAPI('/wave-categories/reorder', {
      method: 'PUT', body: { categories: ids.map((id, i) => ({ id, sortOrder: i })) },
    }), loadCategories);
  }, [fetchAPI, saveOrder, loadCategories]);

  const handleWSMessage = useCallback((data) => {
    // Log ALL incoming WebSocket messages (for debugging)
    if (data.type?.startsWith('call_')) {
      console.log('🔌 [WS] Received message:', data.type, data);
    }

    // Live broadcasts (v2.109.0): the wave's live bar listens for these.
    if (data.type === 'broadcast_started' || data.type === 'broadcast_ended') {
      window.dispatchEvent(new CustomEvent('cortex:broadcast', { detail: data }));
      if (data.type === 'broadcast_started' && data.broadcast?.createdBy !== user?.id) {
        showToastMsg(`🔴 Live now: ${data.broadcast?.title || 'a broadcast'}`, 'success');
      }
      return;
    }

    // Read server feature flags on connect
    if (data.type === 'auth_success') {
      setForceWaveEncryption(!!data.forceWaveEncryption);
      return;
    }

    // Account moderated — show reason and force logout (v2.37.0)
    if (data.type === 'account_moderated') {
      showToastMsg(`Account ${data.status}: ${data.reason || 'Contact an administrator'}`, 'error');
      setTimeout(() => logout?.(), 2000);
      return;
    }

    // Handle ping/wave read events - these are always followed by unread_count_update event
    // Don't call loadWaves() here to avoid duplicate API calls and race conditions
    if (data.type === 'ping_read' || data.type === 'message_read' || data.type === 'wave_read') {
      console.log(`📖 ${data.type} event received, waiting for unread_count_update...`);
      return;
    }

    // Handle both legacy (new_message) and new (new_ping) event names
    if (data.type === 'new_message' || data.type === 'new_ping' || data.type === 'message_edited' || data.type === 'ping_edited' || data.type === 'message_deleted' || data.type === 'ping_deleted' || data.type === 'wave_created' || data.type === 'wave_updated' || data.type === 'message_reaction' || data.type === 'ping_reaction' || data.type === 'wave_invite_received' || data.type === 'wave_broadcast_received' || data.type === 'ping_threaded' || data.type === 'ping_reparented' || data.type === 'ping_pinned'
        // v2.122.0 — expiring pings, and a wave's timer changing
        || data.type === 'pings_expired' || data.type === 'wave_settings_changed'
        // v2.155.0 — a wave turned encrypted, and its earlier pings re-encrypted
        || data.type === 'wave_encrypted') {
      loadWaves();
      // The notifications that quoted an expired ping are gone on the server.
      if (data.type === 'pings_expired') {
        setNotificationRefreshTrigger(prev => prev + 1);
        fetchAPI('/notifications/by-wave').then(result => setWaveNotifications(result.countsByWave || {})).catch(() => {});
      }
      // If the event is for the currently viewed wave, trigger a reload
      // Extract waveId from different event structures
      // A ping from another server arrives as `ping`, not `data` (v2.153.0:
      // the open wave never reloaded for one).
      const eventWaveId = data.waveId || data.data?.wave_id || data.data?.waveId || data.ping?.waveId || data.ping?.wave_id;
      if (selectedWave && eventWaveId === selectedWave.id) {
        console.log(`🔄 Reloading wave ${selectedWave.id} due to ${data.type} event`);
        setWaveReloadTrigger(prev => prev + 1);
      }

      // Note: Browser notifications are handled by the 'notification' event (server-filtered)
      // not here — see the notification handler below
    } else if (data.type === 'wave_deleted') {
      showToastMsg(NOTIFICATION.waveDeleted(data.wave?.title || 'Unknown'), 'info');
      // Close tab for deleted wave
      setOpenTabs(prev => {
        const tab = prev.find(t => t.waveId === data.waveId);
        if (tab) {
          const next = prev.filter(t => t.id !== tab.id);
          if (tab.id === activeTabId) {
            if (next.length > 0) {
              const idx = prev.indexOf(tab);
              setActiveTabId(next[Math.min(idx, next.length - 1)].id);
            } else {
              setActiveTabId(null);
            }
            setFocusStack([]);
          }
          return next;
        }
        return prev;
      });
      loadWaves();
    } else if (data.type === 'wave_key_rotated') {
      // E2EE: Wave key was rotated, invalidate cached key
      if (e2eeRef.current.isUnlocked && data.waveId) {
        e2eeRef.current.invalidateWaveKey(data.waveId);
        // Reload wave if currently viewing it to re-fetch and re-decrypt with new key
        if (selectedWave?.id === data.waveId) {
          setWaveReloadTrigger(prev => prev + 1);
        }
        showToastMsg(NOTIFICATION.keyRotated, 'info');
      }
    } else if (data.type === 'wave_key_request') {
      // Another participant needs us to re-encrypt the wave key for them (v2.47.3).
      // v2.143.0: by who they are; the device looks their key up itself.
      // v2.153.0: or someone on another server (`remote: { nodeName, userId }`).
      if (e2eeRef.current.isUnlocked && data.waveId && data.requestId && (data.requesterId || data.remote)) {
        e2eeRef.current.grantWaveKey(data.waveId, data.requestId, data.requesterId || null, data.versions, data.remote || null);
      }
    } else if (data.type === 'wave_rekey_needed') {
      // Someone who held this wave's key has left, and we can renew it (v2.143.0).
      if (e2eeRef.current.isUnlocked) e2eeRef.current.runPendingRotations();
    } else if (data.type === 'e2ee_key_changed') {
      if (data.userId && data.nodeName) e2eeRef.current.forgetRemoteKeys?.(data.userId, data.nodeName); // v2.185.12
    } else if (data.type === 'wave_key_granted') {
      // We received a redistributed wave key — reload the wave to decrypt content (v2.47.3)
      if (e2eeRef.current.isUnlocked && data.waveId) {
        e2eeRef.current.invalidateWaveKey(data.waveId);
        // Always reload — even if not currently viewing the wave, reload so messages decrypt
        // when the user is on a different wave the reload is harmless (WaveView reloads its own wave)
        setWaveReloadTrigger(prev => prev + 1);
      }
    } else if (data.type === 'participant_added') {
      // Someone was added to a wave we're in
      if (selectedWave?.id === data.waveId) {
        setWaveReloadTrigger(prev => prev + 1);
      }
      showToastMsg(NOTIFICATION.participantAdded(data.participant?.name || 'Someone'), 'info');
    } else if (data.type === 'participant_removed') {
      // Someone was removed from a wave we're in
      if (data.userId === user?.id) {
        // We were removed — close the tab for this wave
        const removedTab = openTabs.find(t => t.waveId === data.waveId);
        if (removedTab) closeTab(removedTab.id);
        showToastMsg(NOTIFICATION.removedFromWave(data.wave?.title || `a ${T.wave}`), 'info');
        loadWaves();
      } else {
        // Someone else was removed
        if (selectedWave?.id === data.waveId) {
          setWaveReloadTrigger(prev => prev + 1);
        }
        showToastMsg(data.wasSelf ? NOTIFICATION.participantLeft : NOTIFICATION.participantRemoved, 'info');
      }
    } else if (data.type === 'wave_invitations_changed') {
      // An invitation to us arrived, was withdrawn or expired; or, for a wave
      // we are in, someone was invited or answered (v2.130.0).
      loadWaveInvitationsRef.current?.();
      if (data.waveId && selectedWave?.id === data.waveId) setWaveReloadTrigger(prev => prev + 1);
    } else if (data.type === 'added_to_wave') {
      // We were added to a wave
      showToastMsg(NOTIFICATION.addedToWave(data.wave?.title || `a ${T.wave}`), 'success');
      loadWaves();
    } else if (data.type === 'category_created' || data.type === 'category_updated' || data.type === 'category_deleted' || data.type === 'categories_reordered') {
      // Category management events (v2.2.0)
      console.log(`📁 Category event: ${data.type}`);
      loadCategories();
    } else if (data.type === 'wave_category_changed' || data.type === 'wave_pinned_changed') {
      // Wave organization events (v2.2.0)
      console.log(`📌 Wave organization event: ${data.type}`);
      loadWaves();
      loadCategories();
    } else if (data.type === 'removed_from_wave') {
      // We were removed from a wave (by someone else) — close its tab
      // v2.134.0: kept for a Community this person is not in.
      showToastMsg(data.reason === 'community'
        ? `${plainText(data.wave?.title || `A ${T.wave}`)} now belongs to ${plainText(data.communityName || 'a community')}, which you're not in`
        : NOTIFICATION.removedFromWave(data.wave?.title || `a ${T.wave}`), 'info');
      const removedTab2 = openTabs.find(t => t.waveId === data.wave?.id);
      if (removedTab2) closeTab(removedTab2.id);
      loadWaves();
    } else if (data.type === 'user_typing') {
      // Handle typing indicator
      const { waveId, userId, userName } = data;

      // Clear existing timeout for this user in this wave
      const timeoutKey = `${waveId}-${userId}`;
      if (typingTimeoutsRef.current[timeoutKey]) {
        clearTimeout(typingTimeoutsRef.current[timeoutKey]);
      }

      // Add user to typing list
      setTypingUsers(prev => ({
        ...prev,
        [waveId]: {
          ...(prev[waveId] || {}),
          [userId]: { name: userName, timestamp: Date.now() }
        }
      }));

      // Remove user after 5 seconds
      typingTimeoutsRef.current[timeoutKey] = setTimeout(() => {
        setTypingUsers(prev => {
          const waveTyping = { ...(prev[waveId] || {}) };
          delete waveTyping[userId];
          return {
            ...prev,
            [waveId]: waveTyping
          };
        });
        delete typingTimeoutsRef.current[timeoutKey];
      }, 5000);
    } else if (data.type === 'contact_request_received') {
      // Someone sent us a contact request
      setContactRequests(prev => [data.request, ...prev]);
      showToastMsg(NOTIFICATION.contactRequestReceived(data.request.from_user?.displayName || 'Someone'), 'info');
    } else if (data.type === 'contact_request_accepted') {
      // Our request was accepted
      setSentContactRequests(prev => prev.filter(r => r.id !== data.requestId));
      showToastMsg(NOTIFICATION.contactRequestAccepted, 'success');
      // Reload contacts since we have a new one
      fetchAPI('/contacts').then(setContacts).catch(console.error);
    } else if (data.type === 'contact_request_declined') {
      // Our request was declined
      setSentContactRequests(prev => prev.filter(r => r.id !== data.requestId));
      showToastMsg(NOTIFICATION.contactRequestDeclined, 'info');
    } else if (data.type === 'contact_request_cancelled') {
      // Request to us was cancelled
      setContactRequests(prev => prev.filter(r => r.id !== data.requestId));
    } else if (data.type === 'contact_request_expired') {
      // Our contact request expired (v2.38.0)
      setSentContactRequests(prev => prev.filter(r => r.id !== data.requestId));
      showToastMsg(NOTIFICATION.contactRequestExpired, 'info');
    } else if (data.type === 'crew_invitation_expired') {
      // Our crew invitation expired (v2.38.0)
      showToastMsg(NOTIFICATION.crewInviteExpired, 'info');
    } else if (data.type === 'group_invitation_received') {
      // Someone invited us to a crew
      setGroupInvitations(prev => [data.invitation, ...prev]);
      const crewName = data.invitation.group?.name || `a ${T.crew}`;
      const inviterName = data.invitation.invited_by_user?.displayName || 'Someone';
      showToastMsg(NOTIFICATION.crewInviteReceived(inviterName, crewName), 'info');
    } else if (data.type === 'group_invitation_accepted') {
      // Our invitation was accepted - reload crews since someone joined
      showToastMsg(NOTIFICATION.crewInviteAccepted, 'success');
      fetchAPI('/groups').then(setGroups).catch(console.error);
    } else if (data.type === 'group_invitation_declined') {
      // Our invitation was declined
      showToastMsg(NOTIFICATION.crewInviteDeclined, 'info');
    } else if (data.type === 'group_invitation_cancelled') {
      // Invitation to us was cancelled
      setGroupInvitations(prev => prev.filter(i => i.id !== data.invitationId));
    } else if (data.type === 'notification') {
      // New notification received - refresh wave notification badges
      console.log('🔔 New notification:', data.notification?.type);
      setNotificationRefreshTrigger(prev => prev + 1);
      // Reload wave notifications for updated badges
      fetchAPI('/notifications/by-wave').then(result => {
        setWaveNotifications(result.countsByWave || {});
      }).catch(e => console.error('Failed to update wave notifications:', e));

      // Show browser notification popup
      // Server already filters by per-type preferences (never = no event sent)
      const notif = data.notification;
      if (notif && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        const prefs = notifPrefsRef.current;
        if (prefs && prefs.enabled !== false) {
          // Suppress if user is actively viewing this wave
          const viewingWave = selectedWave?.id === notif.waveId && document.hasFocus();
          if (prefs.suppressWhileFocused && viewingWave) {
            console.log('🔕 Suppressed browser notification (viewing wave)');
          } else {
            // Check app_closed level: skip popup if tab is visible
            const typeToKey = { direct_mention: 'directMentions', reply: 'replies', wave_activity: 'waveActivity', burst: 'burstEvents' };
            const prefKey = typeToKey[notif.type];
            const level = prefKey ? (prefs[prefKey] || 'always') : 'always';
            const tabVisible = document.visibilityState === 'visible';

            if (level === 'app_closed' && tabVisible) {
              console.log('🔕 Suppressed browser notification (app_closed + tab visible)');
            } else {
              try {
                const n = new Notification(notif.title || 'Cortex', {
                  body: notif.body || '',
                  tag: notif.groupKey || notif.id,
                  renotify: true,
                });
                n.onclick = () => {
                  window.focus();
                  if (notif.waveId) {
                    openWaveTab({ id: notif.waveId, title: '' });
                    setActiveView('waves');
                  }
                };
              } catch (e) {
                console.error('Failed to show browser notification:', e);
              }
            }
          }
        }
      }
    } else if (data.type === 'unread_count_update') {
      // Notification count changed - refresh wave notification badges and wave list
      console.log('🔔 Notification count updated');
      setNotificationRefreshTrigger(prev => prev + 1);
      // Reload wave notifications for updated badges
      fetchAPI('/notifications/by-wave').then(result => {
        setWaveNotifications(result.countsByWave || {});
      }).catch(e => console.error('Failed to update wave notifications:', e));
      // Also refresh wave list to update unread counts
      loadWaves();
    } else if (data.type === 'federation_request_received') {
      // New federation request received (admin only)
      console.log('📨 Federation request received:', data.request?.fromNodeName);
      setFederationRequestsRefresh(prev => prev + 1);
      if (user?.isAdmin) {
        showToastMsg(NOTIFICATION.federationRequest(data.request?.fromNodeName || 'unknown server'), 'info');
      }
    } else if (data.type === 'instance_config_changed') {
      setInstanceConfigVersion(v => v + 1);
    } else if (data.type === 'list_order_changed' || data.type === 'community_order_changed') {
      // Someone rearranged the list: this person on another device, or a
      // Community's manager (v2.121.0). Not while this device is mid-arrange:
      // its own saves echo back here, and re-reading between two quick taps
      // could briefly undo the second.
      if (Date.now() - lastLocalReorderRef.current > 4000) {
        loadWaves();
        loadCommunityChannelsRef.current?.();
      }
    } else if (data.type === 'community_roles_changed') {
      // This person was made, or stopped being, an admin or moderator
      // (v2.124.0): what the channel list offers them follows their roles.
      // Since v2.134.0 roles also decide which narrowed waves they see.
      loadCommunityChannelsRef.current?.();
      loadWaves();
    } else if (data.type === 'voice_presence') {
      // Someone joined or left a Community voice channel (v2.118.0).
      setVoicePresence(prev => ({ ...prev, [data.channelId]: data.participants || [] }));
      if (typeof data.stage === 'boolean') setVoiceStage(prev => ({ ...prev, [data.channelId]: data.stage }));
    } else if (data.type === 'voice_notice') {
      // Something happened to us in a voice channel (v2.119.0).
      const message = {
        video_full: 'The cameras in this channel are full, so yours was turned off',
        speaker: 'You can speak now. Unmute when you are ready',
        audience: 'You are back in the audience',
      }[data.notice];
      if (message && globalVoiceCallRef.current?.voiceChannel?.channelId === data.channelId) {
        if (data.notice === 'speaker') globalVoiceCallRef.current.setHandRaised(false);
        showToastMsg(message, 'info');
      }
    } else if (data.type === 'voice_move') {
      // A moderator moved us to another voice channel (v2.119.0). The app does
      // the move: a fresh join, checked by the server like any other.
      const vc = globalVoiceCallRef.current;
      if (vc?.voiceChannel?.channelId === data.fromChannelId) {
        vc.joinVoiceChannel({ communityId: data.communityId, channelId: data.channelId, name: data.name })
          .then(r => showToastMsg(r?.error || `A moderator moved you to 🔊 ${data.name}`, r?.error ? 'error' : 'info'));
      }
    } else if (data.type === 'direct_call') {
      // A direct call changed (v2.145.0): ringing here, answered, over.
      voiceCallService.handleDirectCallUpdate(data.call);
      setCallsVersion(v => v + 1);
    } else if (data.type === 'call_presence') {
      // Someone joined or left a wave call (v2.118.0).
      setActiveCalls(prev => {
        const next = { ...prev };
        if (data.participantCount > 0) {
          next[data.waveId] = { participantCount: data.participantCount, participants: data.participants || [] };
        } else {
          delete next[data.waveId];
        }
        return next;
      });
    } else if (data.type === 'wave_table_updated') {
      // A table's GMs decide who sees which rolls (v2.158.0): ask again.
      forgetWaveRolls(data.waveId);
      window.dispatchEvent(new CustomEvent('cortex:wave-table-updated', { detail: { waveId: data.waveId } }));
    } else if (data.type === 'table_doc_updated') {
      // The GM's documents (v2.160.0): only ids travel.
      window.dispatchEvent(new CustomEvent('cortex:table-doc-updated', { detail: { waveId: data.waveId, docId: data.docId, kind: data.kind } }));
    } else if (data.type === 'table_gm_key') {
      // The GM key changed or was shared with this person (v2.162.0).
      window.dispatchEvent(new CustomEvent('cortex:table-gm-key', { detail: { waveId: data.waveId } }));
    } else if (data.type === 'table_roll') {
      window.dispatchEvent(new CustomEvent('cortex:table-roll', { detail: { waveId: data.waveId, rollId: data.rollId, ref: data.ref } }));
    } else if (data.type === 'character_sheet_updated') {
      // Only the id travels (v2.159.0): an open sheet reads itself again.
      window.dispatchEvent(new CustomEvent('cortex:sheet-updated', { detail: { waveId: data.waveId, sheetId: data.sheetId } }));
    } else if (data.type === 'watch_party_started' || data.type === 'watch_party_state') {
      // A party started, or the state asked for on joining (v2.155.3: one shape).
      const party = normaliseParty(data.party, data.waveId);
      if (party?.waveId) {
        setActiveWatchParties(prev => ({ ...prev, [party.waveId]: party }));
        if (data.type === 'watch_party_started' && party.hostId !== user?.id) {
          showToastMsg(NOTIFICATION.watchPartyStarted(party.hostName || 'Someone'), 'info');
        }
      }
    } else if (data.type === 'watch_party_ended') {
      const { waveId, partyId } = data;
      setActiveWatchParties(prev => {
        if (prev[waveId]?.id !== partyId) return prev;
        const next = { ...prev };
        delete next[waveId];
        return next;
      });
      if (watchPartyPlayer?.partyId === partyId) {
        setWatchPartyPlayer(null);
        showToastMsg(NOTIFICATION.watchPartyEnded, 'info');
      }
    } else if (data.type === 'watch_party_sync' || data.type === 'watch_party_command') {
      // The host's heartbeat (where it is) or a play, pause or seek.
      const { waveId, partyId } = data;
      setActiveWatchParties(prev => (prev[waveId]?.id === partyId
        ? { ...prev, [waveId]: applyPlayback(prev[waveId], {
          command: data.command,
          position: data.type === 'watch_party_sync' ? data.playbackPosition : data.position,
          isPlaying: data.isPlaying,
        }) }
        : prev));
    } else if (data.type === 'wave_event_created' || data.type === 'wave_event_updated' || data.type === 'wave_event_deleted') {
      // Calendar events updated — CalendarView will reload on next render via its own loadEvents
      // No-op here: CalendarView manages its own state
    } else if (data.type === 'calendar_reminder') {
      console.log('📅 calendar_reminder received:', data);
      setCalendarReminders(prev => {
        // Avoid duplicate alerts for same event+window
        const key = `${data.eventId}-${data.window}`;
        if (prev.some(r => r.id === key)) return prev;
        return [...prev, {
          id: key,
          eventId: data.eventId,
          eventTitle: data.eventTitle || data.message || 'Upcoming event',
          eventTime: data.eventTime || null,
          eventDate: data.eventDate || null,
          location: data.location || null,
          window: data.window || 'login',
          waveId: data.waveId || null,
        }];
      });
    }
  }, [loadWaves, selectedWave, showToastMsg, user, waves, openWaveTab, closeTab, openTabs, activeTabId, setActiveView, fetchAPI, watchPartyPlayer, logout]);

  const { connected: wsConnected, sendMessage: sendWSMessage, serverVersion } = useWebSocket(token, handleWSMessage);

  // Trigger notification poll on WebSocket reconnect
  const prevWsConnectedRef = useRef(false);
  useEffect(() => {
    if (wsConnected && !prevWsConnectedRef.current) {
      notifSyncRef.current?.onWebSocketReconnect();
    }
    prevWsConnectedRef.current = wsConnected;
  }, [wsConnected]);

  const loadContacts = useCallback(async () => {
    try { setContacts(await fetchAPI('/contacts')); } catch (e) { console.error(e); }
  }, [fetchAPI]);

  // "New wave with these people" (v2.132.0): the wave's group (made from its
  // people if it is a private wave), then the new-wave dialog with it chosen.
  const [newWaveGroupId, setNewWaveGroupId] = useState(null);
  const [newWaveTravellers, setNewWaveTravellers] = useState(null);
  const startWaveWithPeople = useCallback(async (waveId, travellers = []) => {
    try {
      const { groupId } = await fetchAPI(`/waves/${waveId}/group`, { method: 'POST' });
      setGroups(await fetchAPI('/groups'));
      setNewWaveContainer(null);
      setNewWaveGroupId(groupId);
      setNewWaveTravellers(travellers.length ? travellers : null);
      setShowNewWave(true);
    } catch (err) {
      showToastMsg(err.message || `Could not start a new ${T.wave}`, 'error');
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fetchAPI]);

  const loadGroups = useCallback(async () => {
    try { setGroups(await fetchAPI('/groups')); } catch (e) { console.error(e); }
  }, [fetchAPI]);

  const loadContactRequests = useCallback(async () => {
    try {
      const [received, sent] = await Promise.all([
        fetchAPI('/contacts/requests'),
        fetchAPI('/contacts/requests/sent')
      ]);
      setContactRequests(received);
      setSentContactRequests(sent);
    } catch (e) { console.error('Failed to load contact requests:', e); }
  }, [fetchAPI]);

  const loadGroupInvitations = useCallback(async () => {
    try {
      const invitations = await fetchAPI('/groups/invitations');
      setGroupInvitations(invitations);
    } catch (e) { console.error('Failed to load group invitations:', e); }
  }, [fetchAPI]);

  const loadWaveInvitations = useCallback(async () => {
    try {
      // v2.134.0: invitations into a Community share the box, marked by kind.
      const [data, community] = await Promise.all([
        fetchAPI('/wave-invitations'),
        fetchAPI('/community-invitations').catch(() => null),
      ]);
      setWaveInvitations([
        ...(community?.invitations || []).map(c => ({ ...c, kind: 'community', id: `community:${c.communityId}` })),
        ...(data?.invitations || []),
      ]);
    } catch (e) { console.error('Failed to load wave invitations:', e); }
  }, [fetchAPI]);
  loadWaveInvitationsRef.current = loadWaveInvitations;

  // The invitations sit at the top of the home list: go there (v2.130.0).
  const showInvitations = useCallback(() => {
    setActiveView('waves');
    setOpenContainer(null);
    setSidebarCollapsed(false);
    loadWaveInvitations();
  }, [loadWaveInvitations]);

  // A push for an invitation opens /?invitations=1.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('invitations') !== '1') return;
    showInvitations();
    params.delete('invitations');
    const rest = params.toString();
    window.history.replaceState(window.history.state, '', window.location.pathname + (rest ? `?${rest}` : ''));
  }, [showInvitations]);

  const acceptWaveInvitation = useCallback(async (invitation) => {
    if (invitation.kind === 'community') {
      try {
        await fetchAPI(`/community-invitations/${invitation.communityId}/accept`, { method: 'POST' });
        setWaveInvitations(prev => prev.filter(i => i.id !== invitation.id));
        showToastMsg(`You joined ${invitation.communityName}`, 'success');
        await loadWaves();
        loadCommunityChannelsRef.current?.();
      } catch (err) {
        showToastMsg(err.message || 'Could not accept the invitation', 'error');
        loadWaveInvitations();
      }
      return;
    }
    try {
      const res = await fetchAPI(`/wave-invitations/${invitation.id}/accept`, { method: 'POST' });
      setWaveInvitations(prev => prev.filter(i => i.id !== invitation.id));
      await loadWaves();
      if (res?.wave?.id) { setActiveView('waves'); selectWave({ id: res.wave.id, title: res.wave.title, privacy: res.wave.privacy }); }
    } catch (err) {
      showToastMsg(err.message || 'Could not accept the invitation', 'error');
      loadWaveInvitations();
    }
  }, [fetchAPI, loadWaves, loadWaveInvitations, showToastMsg, selectWave]);

  const declineWaveInvitation = useCallback(async (invitation, { block = false } = {}) => {
    try {
      const path = invitation.kind === 'community'
        ? `/community-invitations/${invitation.communityId}/decline`
        : `/wave-invitations/${invitation.id}/decline`;
      await fetchAPI(path, { method: 'POST', body: { block } });
      setWaveInvitations(prev => prev.filter(i => i.id !== invitation.id));
      if (block) loadBlockedMutedUsersRef.current?.();
    } catch (err) {
      showToastMsg(err.message || 'Could not decline the invitation', 'error');
    }
  }, [fetchAPI, showToastMsg]);

  const loadWaveNotifications = useCallback(async () => {
    try {
      const data = await fetchAPI('/notifications/by-wave');
      setWaveNotifications(data.countsByWave || {});
    } catch (e) { console.error('Failed to load wave notifications:', e); }
  }, [fetchAPI]);

  const loadActiveCalls = useCallback(async () => {
    try {
      const data = await fetchAPI('/waves/active-calls');
      const callsMap = {};
      (data.calls || []).forEach(call => {
        callsMap[call.waveId] = {
          participantCount: call.participantCount,
          participants: call.participants
        };
      });
      setActiveCalls(callsMap);
    } catch (e) { console.error('Failed to load active calls:', e); }
  }, [fetchAPI]);

  const loadBlockedMutedUsers = useCallback(async () => {
    try {
      const [blockedData, mutedData] = await Promise.all([
        fetchAPI('/users/blocked'),
        fetchAPI('/users/muted')
      ]);
      setBlockedUsers(blockedData.blockedUsers || []);
      setMutedUsers(mutedData.mutedUsers || []);
    } catch (e) { console.error('Failed to load blocked/muted users:', e); }
  }, [fetchAPI]);
  loadBlockedMutedUsersRef.current = loadBlockedMutedUsers;

  const handleBlockUser = useCallback(async (userId, nodeName = null) => {
    try {
      await fetchAPI(`/users/${encodeURIComponent(userId)}/block${nodeQuery(nodeName)}`, { method: 'POST' });
      loadBlockedMutedUsers();
      setWaveReloadTrigger(prev => prev + 1);
      return true;
    } catch (e) {
      console.error('Failed to block user:', e);
      return false;
    }
  }, [fetchAPI, loadBlockedMutedUsers]);

  const handleUnblockUser = useCallback(async (userId, nodeName = null) => {
    try {
      await fetchAPI(`/users/${encodeURIComponent(userId)}/block${nodeQuery(nodeName)}`, { method: 'DELETE' });
      loadBlockedMutedUsers();
      setWaveReloadTrigger(prev => prev + 1);
      return true;
    } catch (e) {
      console.error('Failed to unblock user:', e);
      return false;
    }
  }, [fetchAPI, loadBlockedMutedUsers]);

  const handleMuteUser = useCallback(async (userId, nodeName = null) => {
    try {
      await fetchAPI(`/users/${encodeURIComponent(userId)}/mute${nodeQuery(nodeName)}`, { method: 'POST' });
      loadBlockedMutedUsers();
      setWaveReloadTrigger(prev => prev + 1);
      return true;
    } catch (e) {
      console.error('Failed to mute user:', e);
      return false;
    }
  }, [fetchAPI, loadBlockedMutedUsers]);

  const handleUnmuteUser = useCallback(async (userId, nodeName = null) => {
    try {
      await fetchAPI(`/users/${encodeURIComponent(userId)}/mute${nodeQuery(nodeName)}`, { method: 'DELETE' });
      loadBlockedMutedUsers();
      setWaveReloadTrigger(prev => prev + 1);
      return true;
    } catch (e) {
      console.error('Failed to unmute user:', e);
      return false;
    }
  }, [fetchAPI, loadBlockedMutedUsers]);

  // Watch party handlers (v2.14.0)
  const loadActiveWatchParties = useCallback(async () => {
    try {
      const data = await fetchAPI('/jellyfin/watch-parties/active');
      const partiesMap = {};
      (data.parties || []).forEach(raw => {
        const party = normaliseParty(raw);
        if (party?.waveId) partiesMap[party.waveId] = party;
      });
      setActiveWatchParties(partiesMap);
    } catch (e) {
      // Jellyfin might not be configured - ignore
      console.log('Watch parties not available:', e.message);
    }
  }, [fetchAPI]);

  // Joining is watching: there is no server-side membership. Ask for the
  // party's state as it is now, then open the player (v2.155.3; this called
  // join and leave routes that never existed).
  const handleJoinWatchParty = useCallback((waveId, partyId) => {
    sendWSMessage({ type: 'watch_party_join', partyId });
    setWatchPartyPlayer({ waveId, partyId });
  }, [sendWSMessage]);

  const handleLeaveWatchParty = useCallback(() => {
    setWatchPartyPlayer(null);
  }, []);

  const handleOpenWatchParty = handleJoinWatchParty;

  const handleEndWatchParty = useCallback(async (partyId) => {
    try {
      await fetchAPI(`/watch-parties/${partyId}`, { method: 'DELETE' });
      setWatchPartyPlayer(null);
    } catch (e) {
      showToastMsg(e.message || formatError('Failed to end watch party'), 'error');
    }
  }, [fetchAPI, showToastMsg]);

  // The host's own party, started from a Jellyfin card in a ping: show it and
  // open the player.
  useEffect(() => {
    const onHosted = (e) => {
      const party = e.detail?.party;
      if (!party?.waveId) return;
      setActiveWatchParties(prev => ({ ...prev, [party.waveId]: party }));
      setWatchPartyPlayer({ waveId: party.waveId, partyId: party.id });
    };
    window.addEventListener('cortex:watch-party-hosted', onHosted);
    return () => window.removeEventListener('cortex:watch-party-hosted', onHosted);
  }, []);

  // Dismiss alert handler
  const handleDismissAlert = useCallback(async (alertId) => {
    try {
      await fetchAPI(`/alerts/${alertId}/dismiss`, { method: 'POST' });
      // The crawl bar will refresh on its own interval, but we can show a toast
      showToastMsg('Alert dismissed', 'success');
    } catch (e) {
      console.error('Failed to dismiss alert:', e);
      showToastMsg(formatError('Failed to dismiss alert'), 'error');
    }
  }, [fetchAPI, showToastMsg]);

  // Focus View handlers
  const handleFocusPing = useCallback((waveId, ping) => {
    // Prevent focusing on the same ping that's already on the stack
    setFocusStack(prev => {
      const lastFocused = prev[prev.length - 1];
      if (lastFocused?.pingId === ping.id) {
        return prev; // Already focused on this ping
      }
      return [...prev, { waveId, pingId: ping.id, ping }];
    });
  }, []);

  const handleFocusBack = useCallback(() => {
    // Pop the last item from the focus stack
    setFocusStack(prev => prev.slice(0, -1));
  }, []);

  const handleFocusClose = useCallback(() => {
    // When closing focus view, scroll WaveView to the originally focused ping
    setFocusStack(prev => {
      if (prev.length > 0) {
        // Set scroll target to the first focused ping so WaveView scrolls to it
        setScrollToMessageId(prev[0].pingId);
      }
      return [];
    });
  }, []);

  const handleFocusDeeper = useCallback((ping) => {
    // Focus on a child ping within the current focus view
    setFocusStack(prev => {
      if (prev.length === 0) return prev;

      // Prevent focusing on the same ping that's already focused
      const lastFocused = prev[prev.length - 1];
      if (lastFocused?.pingId === ping.id) {
        return prev; // Already focused on this ping
      }

      const currentWaveId = lastFocused.waveId;
      return [...prev, { waveId: currentWaveId, pingId: ping.id, ping }];
    });
  }, []);

  // Thread panel handlers (v2.38.0)
  const handleOpenThread = useCallback((waveId, message, extra = {}) => {
    // canRemovePings comes from the wave the thread was opened in (v2.140.0).
    setActiveThread({ waveId, rootMessage: message, canRemovePings: !!extra.canRemovePings });
  }, []);

  const handleCloseThread = useCallback(() => {
    setActiveThread(null);
  }, []);

  // Move mode handlers (v2.39.0)
  const handleStartMove = useCallback((message, waveId) => {
    const preview = (message.content || '').replace(/<[^>]*>/g, '').slice(0, 50);
    setMoveSource({ messageId: message.id, waveId, preview });
  }, []);

  const handleCancelMove = useCallback(() => {
    setMoveSource(null);
  }, []);

  const handleCompleteMove = useCallback(async (targetMessageId) => {
    if (!moveSource) return;
    try {
      const result = await fetchAPI(`/pings/${encodeURIComponent(moveSource.messageId)}/reparent`, {
        method: 'POST',
        body: { newParentId: targetMessageId || null }
      });
      if (result.success) {
        showToastMsg('Message moved');
        setWaveReloadTrigger(prev => prev + 1);
      } else {
        showToastMsg(result.error || 'Failed to move message');
      }
    } catch (err) {
      showToastMsg('Failed to move message');
    }
    setMoveSource(null);
  }, [moveSource, fetchAPI, showToastMsg]);

  // Sync tab titles when waves data updates
  useEffect(() => {
    if (waves.length === 0 || openTabs.length === 0) return;
    setOpenTabs(prev => prev.map(tab => {
      const wave = waves.find(w => w.id === tab.waveId);
      if (wave && (wave.title !== tab.title || wave.privacy !== tab.privacy)) {
        return { ...tab, title: wave.title, privacy: wave.privacy };
      }
      return tab;
    }));
  }, [waves]);

  // Navigate to a different wave (used after breakout)
  const handleNavigateToWave = useCallback((wave) => {
    // Clear focus stack and navigate to the new wave
    setFocusStack([]);
    openWaveTab(wave);
    setActiveView('waves');
    // Reload waves to include the new one
    loadWaves();
  }, [loadWaves, openWaveTab]);

  // Navigate to a wave by ID (used by notifications)
  const handleNavigateToWaveById = useCallback(async (waveId, pingId) => {
    try {
      // Fetch the wave if we don't have it
      let wave = waves.find(w => w.id === waveId);
      if (!wave) {
        // A hidden one is opened all the same: WaveView asks for the PIN (v2.185.10).
        wave = await fetchAPI(`/waves/${waveId}`).catch((err) => {
          if (err.code === 'GHOST_LOCKED') return { id: waveId, title: '' };
          throw err;
        });
      }
      if (wave) {
        setFocusStack([]);
        openWaveTab(wave);
        setActiveView('waves');

        // If pingId provided, mark it as read and set it for WaveView to scroll to
        if (pingId) {
          // Mark the ping as read since user is navigating to it
          try {
            await fetchAPI(`/pings/${encodeURIComponent(pingId)}/read`, { method: 'POST' });
            // Refresh wave list to update unread counts
            loadWaves();
          } catch (e) {
            // Ignore errors - ping might not exist or already read
          }

          // Set the target ping for WaveView to scroll to after loading
          setScrollToMessageId(pingId);
        }
      }
    } catch (err) {
      console.error('Failed to navigate to wave:', err);
    }
  }, [waves, fetchAPI, loadWaves]);

  useEffect(() => {
    loadWaves();
    loadCategories();
    loadContacts();
    loadGroups();
    loadContactRequests();
    loadGroupInvitations();
    loadWaveInvitations();
    loadBlockedMutedUsers();
    loadWaveNotifications();
    loadActiveCalls();
    loadActiveWatchParties();
    // Check if federation is enabled (public endpoint returns 404 if disabled)
    fetch(`${API_URL}/federation/identity`)
      .then(res => setFederationEnabled(res.ok))
      .catch(() => setFederationEnabled(false));
  }, [loadWaves, loadCategories, loadContacts, loadGroups, loadContactRequests, loadGroupInvitations, loadWaveInvitations, loadBlockedMutedUsers, loadWaveNotifications, loadActiveCalls, loadActiveWatchParties]);

  // Call indicators follow `call_presence` pushes (v2.118.0). They used to be
  // polled every 10 seconds, and every poll made the server ask LiveKit for its
  // whole room list. A push sent while the socket was down is lost, so the full
  // list is reloaded each time it (re)connects.
  useEffect(() => {
    if (wsConnected) loadActiveCalls();
  }, [wsConnected, loadActiveCalls]);
  useEffect(() => {
    if (wsConnected) loadVoicePresence();
  }, [wsConnected, loadVoicePresence]);
  // A call that rang while the socket was down, or the page was closed: the
  // push for it opens the app, and here it rings (v2.145.0).
  useEffect(() => {
    if (wsConnected) voiceCallService.loadLiveCall();
  }, [wsConnected]);
  // The Android app's own ring (v2.146.0): ANSWER there opens the call here.
  useEffect(() => startNativeCalls((callId) => voiceCallService.answerFromRing(callId)), []);
  // Seen ending here first: silence the phone's ring. In a call: stay above
  // the lock screen, as a phone call does, until it ends.
  const ringingId = globalVoiceCall.incomingCall?.id || null;
  const prevRingingId = useRef(null);
  useEffect(() => {
    if (prevRingingId.current && prevRingingId.current !== ringingId) stopNativeRing(prevRingingId.current);
    prevRingingId.current = ringingId;
  }, [ringingId]);
  // Not on first render: ANSWER on a locked phone opened the app above the
  // lock screen already, and the call is still being joined.
  const inDirectCall = !!globalVoiceCall.directCall;
  const wasInDirectCall = useRef(false);
  useEffect(() => {
    if (inDirectCall || wasInDirectCall.current) setCallOverLockScreen(inDirectCall);
    wasInDirectCall.current = inDirectCall;
  }, [inDirectCall]);
  // Which builds are in use (v2.146.0): once per load, no account attached.
  useEffect(() => { if (user) reportClientVersion(storage.getToken()); }, [user]);
  // Back online: key requests and renewals that came while away (v2.145.5).
  useEffect(() => {
    if (wsConnected && e2eeRef.current?.isUnlocked) e2eeRef.current.runPendingRotations();
  }, [wsConnected]);

  // Missed calls since the CALLS tab was last opened, for its badge.
  const CALLS_SEEN_KEY = 'cortex_calls_seen_at';
  useEffect(() => {
    if (!wsConnected) return;
    let cancelled = false;
    fetchAPI('/calls').then(({ calls = [] }) => {
      if (cancelled) return;
      let seen = 0;
      try { seen = Date.parse(localStorage.getItem(CALLS_SEEN_KEY) || '') || 0; } catch { /* private mode */ }
      setMissedCalls(calls.filter(c => isMissedCall(c) && Date.parse(c.createdAt) > seen).length);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [wsConnected, callsVersion, fetchAPI]);
  const markCallsSeen = useCallback(() => {
    try { localStorage.setItem(CALLS_SEEN_KEY, new Date().toISOString()); } catch { /* private mode */ }
    setMissedCalls(0);
  }, []);
  // Opening the CALLS tab from a missed call; a counter so it reopens it
  // even when People is already showing.
  const [peopleOpenCount, setPeopleOpenCount] = useState(0);
  const showCalls = useCallback(() => {
    setPeopleTab('calls');
    setPeopleOpenCount(n => n + 1);
    setActiveView('people');
    markCallsSeen();
  }, [markCallsSeen]);
  // Opened any other way, People starts on CONTACTS as before.
  useEffect(() => {
    if (activeView !== 'people') setPeopleTab(null);
  }, [activeView]);
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('calls') !== '1') return;
    showCalls();
    params.delete('calls');
    const rest = params.toString();
    window.history.replaceState(window.history.state, '', window.location.pathname + (rest ? `?${rest}` : ''));
  }, [showCalls]);

  const placeCall = useCallback(async (person, kind) => {
    const r = await voiceCallService.placeCall(person, kind);
    if (r?.error) showToastMsg(r.error, 'error');
  }, [showToastMsg]);

  // What a direct call has to say when it stops ("Zoe declined").
  const directCallNotice = globalVoiceCall.directCallNotice;
  useEffect(() => {
    if (!directCallNotice) return;
    showToastMsg(directCallNotice, 'info');
    voiceCallService.clearDirectCallNotice();
  }, [directCallNotice, showToastMsg]);
  // A reconnect, not the first connect: the flags were just fetched at start.
  const wsConnectedBefore = useRef(false);
  useEffect(() => {
    if (!wsConnected) return;
    if (wsConnectedBefore.current) setInstanceConfigVersion(v => v + 1);
    wsConnectedBefore.current = true;
  }, [wsConnected]);

  // Rotate footer tagline every 30 seconds
  useEffect(() => {
    const interval = setInterval(() => {
      setFooterTagline(getRandomTagline());
    }, 30000);
    return () => clearInterval(interval);
  }, []);

  // Listen for service worker messages (push notification clicks)
  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;

    const handleSWMessage = (event) => {
      if (event.data?.type === 'navigate-to-wave') {
        console.log('[SW] Received navigate-to-wave:', event.data);
        const { waveId, pingId } = event.data;
        if (waveId) {
          handleNavigateToWaveById(waveId, pingId);
        }
      }
    };

    navigator.serviceWorker.addEventListener('message', handleSWMessage);
    return () => navigator.serviceWorker.removeEventListener('message', handleSWMessage);
  }, [handleNavigateToWaveById]);

  // Re-subscribe to push on load if user previously opted in
  useEffect(() => {
    const token = storage.getToken();
    if (!token) return;

    const setupPushNotifications = async () => {
      // Capacitor native apps: always auto-register for FCM/APNs
      // User accepted permissions at install, no need for explicit opt-in
      // Also handles remote-origin WebView where bridge is unavailable but FCM token is stored
      if (window.Capacitor?.isNativePlatform || localStorage.getItem('farhold_is_capacitor') === 'true') {
        console.log('[Push] Capacitor detected — auto-subscribing via native push');
        const result = await subscribeToPush(token, { silent: true });
        if (result.success) {
          storage.setPushEnabled(true); // Sync the flag for consistency
        } else {
          console.log('[Push] Native auto-subscribe failed (this is ok):', result.reason);
        }
        return;
      }

      // Web: require explicit opt-in
      if (!storage.getPushEnabled()) {
        console.log('[Push] Push not enabled, skipping auto-subscribe');
        return;
      }

      // Only re-subscribe if permission already granted (don't prompt on startup)
      if ('Notification' in window && Notification.permission === 'granted') {
        const result = await subscribeToPush(token, { silent: true });
        if (!result.success) {
          console.log('[Push] Auto-subscribe failed (this is ok):', result.reason);
        }
      }

      // v2.36.0: Check if server still has our subscription (auto-resubscribe after server cleanup)
      try {
        const status = await fetchAPI('/push/status');
        if (status && !status.subscribed) {
          console.log('[Push] Server has no subscription — re-subscribing');
          await subscribeToPush(token, { silent: true });
        }
      } catch (e) {
        console.log('[Push] Status check failed (this is ok):', e.message);
      }
    };

    // Delay to avoid interrupting initial page load
    const timer = setTimeout(setupPushNotifications, 2000);
    return () => clearTimeout(timer);
  }, [user]);

  // Load notification preferences on startup (v2.32.0)
  // Use a ref so the WebSocket handler always reads the latest prefs (avoids stale closure)
  const updateNotifPrefs = useCallback((prefs) => {
    setNotifPrefs(prefs);
    notifPrefsRef.current = prefs;
  }, []);

  useEffect(() => {
    if (!user) return;
    fetchAPI('/notifications/preferences')
      .then(data => updateNotifPrefs(data.preferences))
      .catch(err => console.error('Failed to load notification preferences:', err));
  }, [user, fetchAPI, updateNotifPrefs]);

  // Set up Capacitor native push notification listeners (tap-to-navigate)
  useEffect(() => {
    if (!window.Capacitor?.isNativePlatform) return;

    setupCapacitorPushListeners(({ waveId }) => {
      console.log('[CapPush] Navigating to wave:', waveId);
      openWaveTab({ id: waveId, title: '' });
      setActiveView('waves');
    });
  }, []);

  const handleCreateWave = async (data) => {
    try {
      let body = data;

      // When server requires encryption and E2EE is unlocked, generate key distribution
      if (forceWaveEncryption && e2ee.isUnlocked) {
        try {
          // v2.153.1: with the id its keys are bound to, when the server reserved one.
          const { keyDistribution, waveId, waveIdReservation } = await e2ee.createWaveWithEncryption(data.participants || []);
          body = { ...data, encrypted: true, keyDistribution, ...(waveId ? { waveId, waveIdReservation } : {}) };
        } catch (encErr) {
          console.warn('E2EE key generation failed, creating wave unencrypted:', encErr);
          // Graceful degradation: redistribution will handle key delivery when E2EE is ready
        }
      }

      // Started from a channel header: file it in the same request.
      if (newWaveContainer?.channelId) body = { ...body, channelId: newWaveContainer.channelId };

      const created = await fetchAPI('/waves', { method: 'POST', body });

      // Started from a category header: categories are a per-user label with no
      // create-time route, so apply it straight after. If this fails the wave
      // still exists, uncategorised, which the list already copes with.
      if (newWaveContainer?.categoryId) {
        const waveId = (created && (created.wave?.id || created.id)) || null;
        if (waveId) {
          try {
            await fetchAPI(`/waves/${waveId}/category`, {
              method: 'PUT', body: { category_id: newWaveContainer.categoryId },
            });
          } catch (e) { console.warn('Could not file the new wave in its category:', e); }
        }
      }

      setNewWaveContainer(null);
      // v2.130.0: the people it was started with are asked, not added.
      const invitedCount = created?.invited?.length || 0;
      const refusedCount = created?.refused?.length || 0;
      showToastMsg(invitedCount
        ? `${SUCCESS.waveCreated} Invitation${invitedCount > 1 ? 's' : ''} sent to ${invitedCount} ${invitedCount > 1 ? 'people' : 'person'}.`
        : SUCCESS.waveCreated, 'success');
      if (refusedCount) {
        showToastMsg(`${refusedCount} ${refusedCount > 1 ? 'people' : 'person'} could not be added.`, 'warning');
      }
      // The invitations to people on other servers couldn't be saved; the
      // wave stands and they can be invited again from it.
      const notInvited = created?.notInvited?.length || 0;
      if (notInvited) {
        showToastMsg(`${notInvited} ${notInvited > 1 ? 'people' : 'person'} on other servers ${notInvited > 1 ? 'were' : 'was'} not invited. Invite them again from the ${T.wave}.`, 'warning');
      }
      loadWaves();
      loadCommunityChannels();
    } catch (err) {
      console.error('Failed to create wave:', err);
      showToastMsg(err.message || formatError(`Failed to create ${T.wave}`), 'error');
    }
  };

  /**
   * Start a wave from a group header.
   *
   * A channel is filed server-side in the same request that creates the wave,
   * so a failure cannot leave an orphan. A category is a per-user label with no
   * such route, so it is applied immediately afterwards — worst case the wave
   * exists uncategorised, which is a state the list already handles.
   */
  const handleNewWaveIn = useCallback((container) => {
    setNewWaveContainer(container);
    setShowNewWave(true);
  }, []);

  const handleSearchResultClick = (result) => {
    // Find the wave and open it
    const wave = waves.find(w => w.id === result.waveId);
    if (wave) {
      openWaveTab(wave);
      setScrollToMessageId(result.id);
      setActiveView('waves');
      setShowSearch(false);
    } else {
      showToastMsg(formatError(`${T.Wave} not found or not accessible`), 'error');
    }
  };

  // Instance feature flags (v2.65.0). Re-read when an admin changes them
  // (`instance_config_changed`, v2.118.1) and whenever the socket reconnects,
  // which also catches a change made while this app was asleep.
  useEffect(() => {
    let cancelled = false;
    fetch(`${API_URL}/instance-config`, { cache: 'no-store' })
      .then(r => r.ok ? r.json() : null)
      .then(data => {
        if (!data || cancelled) return;
        setInstanceFeatures(data.features || {});
        try { localStorage.setItem('farhold_instance_features', JSON.stringify(data.features || {})); } catch { /* private mode */ }
        // v2.82.0 — instance vocabulary, cached by setTerminology so later
        // loads paint the right nouns immediately instead of swapping them.
        if (data.terminology) setTerminology(data.terminology);
      })
      .catch(() => { /* keep defaults — every feature stays available */ })
      .finally(() => { if (!cancelled) setInstanceFeaturesLoaded(true); });
    return () => { cancelled = true; };
  }, [instanceConfigVersion]);

  // v2.65.0: the 'settings' view is the former 'profile' view — it was always mostly
  // settings, with profile editing as its first section. Feed is hidden when the admin
  // has switched the instance feature off.
  // Communities is deliberately NOT a nav item. A community channel is the
  // shared version of a wave category, so it appears as a group in the wave
  // list; managing one is a panel. An earlier build made it a tab, and reading
  // a conversation then spanned two destinations — you picked a wave in a
  // channel and were thrown into a different view to read it.
  const navItems = ['waves', 'feed', 'people', 'calendar', 'settings'].filter(
    view => view !== 'feed' || (instanceFeaturesLoaded && instanceFeatures.videoFeed !== false)
  );
  const navLabels = { waves: `${T.WAVES}`, feed: 'FEED', people: 'PEOPLE', calendar: 'CALENDAR', settings: 'SETTINGS' };

  const scanLinesEnabled = user?.preferences?.scanLines !== false; // Default to true

  if (!hasMeasured) {
    return (
      <div style={{ height: '100vh', background: 'var(--bg-base)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--text-dim)', fontFamily: "'Courier New', monospace" }}>
        Initializing...
      </div>
    );
  }

  return (
    <div style={{
      height: '100vh', background: 'linear-gradient(180deg, var(--bg-surface), var(--bg-base))',
      fontFamily: "'Courier New', monospace", color: 'var(--text-primary)',
      display: 'flex', flexDirection: 'column',
    }}>
      <ScanLines enabled={scanLinesEnabled} />
      <HolidayEffectsOverlay enabled={user?.preferences?.holidayEffects !== false} />
      <style>{`
        .message-media {
          max-width: 100%;
          max-height: 400px;
          height: auto;
          border: 1px solid var(--border-subtle);
          border-radius: 2px;
          margin: 8px 0;
          display: block;
        }
        /* Search result highlighting */
        mark {
          background: var(--accent-amber)40;
          color: var(--accent-amber);
          font-weight: bold;
          padding: 0 2px;
          border-radius: 2px;
        }
        /* Calendar reminder slide-in */
        @keyframes slideInRight {
          from { opacity: 0; transform: translateX(40px); }
          to   { opacity: 1; transform: translateX(0); }
        }
        /* Thread navigation highlight animation */
        @keyframes highlight-pulse {
          0%, 100% { border-color: var(--accent-amber); box-shadow: 0 0 0 0 rgba(255, 210, 63, 0.7); }
          50% { border-color: #ffed4e; box-shadow: 0 0 20px 4px rgba(255, 210, 63, 0.4); }
        }
        .highlight-flash > div {
          animation: highlight-pulse 1.5s ease-out;
          border-left-width: 4px !important;
        }
        /* Thread visual connectors */
        .thread-connector {
          position: relative;
        }
        .thread-connector::before {
          content: '';
          position: absolute;
          left: -12px;
          top: 0;
          bottom: 0;
          width: 1px;
          border-left: 1px dashed var(--border-subtle);
        }
        .thread-connector::after {
          content: '';
          position: absolute;
          left: -12px;
          top: 20px;
          width: 12px;
          height: 1px;
          border-top: 1px dashed var(--border-subtle);
        }
        /* Mobile thread connectors - thinner lines and smaller indent */
        @media (max-width: 768px) {
          .thread-connector::before {
            left: -8px;
          }
          .thread-connector::after {
            left: -8px;
            width: 8px;
          }
        }
        /* Font scaling: base font size is set on root div and scales all content */
        /* Elements with explicit fontSize will maintain their relative proportions */
      `}</style>

      {/* Header */}
      <header style={{
        padding: isMobile ? '8px 10px' : '12px 24px',
        paddingTop: isMobile ? 'calc(8px + env(safe-area-inset-top, 0px))' : '12px',
        paddingLeft: isElectronMac ? '88px' : (isMobile ? '10px' : '24px'),
        borderBottom: '2px solid var(--accent-amber)40',
        background: 'linear-gradient(90deg, var(--bg-surface), var(--bg-hover), var(--bg-surface))',
        display: 'flex', alignItems: 'center', gap: isMobile ? '8px' : '12px',
        minWidth: 0, flexWrap: wrapHeader ? 'wrap' : 'nowrap',
        WebkitAppRegion: isElectronMac ? 'drag' : undefined,
      }}>
        {/* Logo and Status */}
        <div style={{ display: 'flex', alignItems: 'center', gap: isMobile ? '8px' : '12px', flexShrink: 0 }}>
          {/* The version lives under Settings → About (v2.114.0). */}
          <GlowText color="var(--accent-amber)" size={isMobile ? '1.2rem' : '1.5rem'} weight={700}>CORTEX</GlowText>
          {/* Status indicators — hidden when the header is tight; the footer
              carries the same ENCRYPTED / API / LIVE readout. */}
          <div style={{ display: tightHeader ? 'none' : 'flex', alignItems: 'center', gap: isMobile ? '6px' : '10px', fontSize: '0.55rem', fontFamily: 'monospace' }}>
            <span style={{ color: 'var(--text-muted)' }}><span style={{ color: 'var(--accent-green)' }}>●</span> ENC</span>
            <span style={{ color: 'var(--text-muted)' }}><span style={{ color: apiConnected ? 'var(--accent-green)' : 'var(--accent-orange)' }}>●</span> API</span>
            <span style={{ color: 'var(--text-muted)' }}><span style={{ color: wsConnected ? 'var(--accent-green)' : 'var(--accent-orange)' }}>●</span> WS</span>
          </div>
        </div>

        {/* Mobile: Spacer + Notifications + Search */}
        {isMobile && (
          <>
            <div style={{ flex: 1 }} />
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <NotificationBell
                fetchAPI={fetchAPI}
                onNavigateToWave={handleNavigateToWaveById}
                onShowInvitations={showInvitations}
                onShowCalls={showCalls}
                isMobile={true}
                refreshTrigger={notificationRefreshTrigger}
                onAllRead={() => { loadWaves(); loadWaveNotifications(); }}
                e2ee={e2ee}
              />
              <button
                onClick={() => setShowSearch(true)}
                style={{
                  padding: '6px 10px',
                  background: 'transparent',
                  border: '1px solid var(--accent-teal)',
                  color: 'var(--accent-teal)',
                  cursor: 'pointer',
                  fontFamily: 'monospace',
                  fontSize: '0.9rem',
                }}
                title="Search messages"
              >
                🔍
              </button>
            </div>
          </>
        )}

        {/* Nav Items - grows to fill space - hidden on mobile (using bottom nav instead) */}
        {!isMobile && (
          <div style={{
            display: 'flex', gap: '4px',
            flex: wrapHeader ? '0 0 100%' : 1,
            order: wrapHeader ? 1 : 0,
            // center only while everything fits. An overflowing flex row that is
            // justify-content:center clips BOTH ends and the start cannot be
            // scrolled back into view — which is how WAVES became unreachable
            // while the tail of SETTINGS stayed clickable.
            justifyContent: tightHeader ? 'flex-start' : 'center',
            // Never push the bell/search/username off the edge: the nav shrinks
            // and scrolls instead of overflowing the header.
            minWidth: 0, overflowX: 'auto', overflowY: 'hidden', scrollbarWidth: 'none',
            // The unread badge is positioned at top:-6px and overflows the button.
            // overflowX:auto forces this box to clip vertically too (an axis set
            // to `visible` computes to `auto` when the other axis is not), which
            // sliced the top off the badge. Pad the box out far enough to contain
            // the badge and its glow, then pull the padding back off the layout.
            paddingTop: '10px', marginTop: '-10px',
            paddingBottom: '4px', marginBottom: '-4px',
            WebkitAppRegion: 'no-drag',
          }}>
            {navItems.map(view => {
              const totalUnread = view === 'waves' ? waves.reduce((sum, w) => sum + (w.unread_count || 0), 0) : 0;
              const pendingRequests = view === 'people' ? (contactRequests.length + groupInvitations.length) : 0;
              const badgeCount = totalUnread || pendingRequests;
              return (
                <button key={view} onClick={() => { setActiveView(view); loadWaves(); loadWaveNotifications(); }} style={{
                  padding: tightHeader ? '8px 10px' : '8px 16px',
                  flexShrink: 0,
                  background: activeView === view ? 'var(--accent-amber)15' : 'transparent',
                  border: `1px solid ${activeView === view ? 'var(--accent-amber)50' : 'var(--border-primary)'}`,
                  color: activeView === view ? 'var(--accent-amber)' : 'var(--text-dim)',
                  cursor: 'pointer', fontFamily: 'monospace', fontSize: '0.8rem', textTransform: 'uppercase',
                  position: 'relative',
                }}>
                  {navLabels[view] || view}
                  {badgeCount > 0 && (
                    <span style={{
                      position: 'absolute',
                      top: '-6px',
                      right: '-6px',
                      background: totalUnread > 0 ? 'var(--accent-orange)' : 'var(--accent-teal)',
                      color: '#fff',
                      fontSize: '0.55rem',
                      fontWeight: 700,
                      padding: '2px 4px',
                      borderRadius: '10px',
                      minWidth: '16px',
                      textAlign: 'center',
                      boxShadow: totalUnread > 0 ? '0 0 8px rgba(255, 107, 53, 0.8)' : '0 0 8px rgba(59, 206, 172, 0.8)',
                    }}>{badgeCount}</span>
                  )}
                </button>
              );
            })}
          </div>
        )}

        {/* Notifications, Search and User - desktop only */}
        {!isMobile && (
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0, marginLeft: wrapHeader ? 'auto' : 0, WebkitAppRegion: 'no-drag' }}>
            <NotificationBell
              fetchAPI={fetchAPI}
              onNavigateToWave={handleNavigateToWaveById}
              onShowInvitations={showInvitations}
                onShowCalls={showCalls}
              isMobile={false}
              refreshTrigger={notificationRefreshTrigger}
              onAllRead={() => { loadWaves(); loadWaveNotifications(); }}
              e2ee={e2ee}
            />
            <button
              onClick={() => setShowSearch(true)}
              style={{
                padding: '8px 12px',
                background: 'transparent',
                border: '1px solid var(--accent-teal)',
                color: 'var(--accent-teal)',
                cursor: 'pointer',
                fontFamily: 'monospace',
                fontSize: '0.8rem',
              }}
              title="Search messages"
            >
              🔍
            </button>
            {!veryTightHeader && (
              <div style={{ textAlign: 'right' }}>
                <div style={{
                  color: 'var(--accent-amber)', fontSize: '0.8rem', whiteSpace: 'nowrap',
                  // capped so a long display name can't reintroduce the overflow
                  maxWidth: '10rem', overflow: 'hidden', textOverflow: 'ellipsis',
                }}>{user?.displayName}</div>
              </div>
            )}
          </div>
        )}
      </header>

      {/* Crawl Bar */}
      {user && (
        <CrawlBar
          fetchAPI={fetchAPI}
          enabled={instanceFeaturesLoaded && instanceFeatures.crawlBar !== false && user?.preferences?.crawlBar?.enabled !== false}
          userPrefs={user?.preferences?.crawlBar || {}}
          isMobile={isMobile}
          onAlertClick={setSelectedAlert}
        />
      )}

      {/* Main */}
      <main style={{ flex: 1, display: 'flex', overflow: 'hidden', flexDirection: isMobile && selectedWave ? 'column' : 'row', paddingBottom: isMobile ? '60px' : '0' }}>
        {activeView === 'waves' && (
          <>
            {/* The rail (v2.125.0) stands in for the list while a panel is open
                beside it, and since v2.129.0 also while the list is collapsed:
                collapsing folds the list to the rail rather than to nothing.
                A Community, category or ⌂ tile on a collapsed rail opens the
                list again, with that panel; a wave tile only opens the wave. */}
            {!isMobile && (sidebarCollapsed || openContainerValid) && (
              <WaveRail
                communities={instanceFeatures.communities === true ? myCommunities : []}
                communityUnread={railData.communityUnread}
                communityVoice={railData.communityVoice}
                categories={waveCategories}
                categoryUnread={railData.categoryUnread}
                uncategorized={railData.uncategorized}
                pinned={railData.pinned}
                looseWaves={railData.looseWaves}
                waveNotifications={waveNotifications}
                openContainer={openContainer}
                selectedWaveId={selectedWave?.id}
                onHome={() => { setOpenContainer(null); setSidebarCollapsed(false); }}
                onOpen={(container) => { setOpenContainer(container); setSidebarCollapsed(false); }}
                onSelectWave={(wave) => { if (wave.id !== selectedWave?.id) keepPanelRef.current = true; selectWave(wave); }}
              />
            )}
            {(!isMobile || !selectedWave) && (
              <div style={{
                width: sidebarCollapsed && !isMobile ? '0px' : (isMobile ? '100%' : '300px'),
                minWidth: 0,
                overflow: 'hidden',
                transition: isMobile ? 'none' : 'width 0.3s ease',
                borderRight: sidebarCollapsed || isMobile ? 'none' : '1px solid var(--border-subtle)',
                flexShrink: 0,
              }} aria-hidden={sidebarCollapsed && !isMobile ? true : undefined}>
                <WaveList
                  onRefresh={loadWaves}
                  waveInvitations={waveInvitations}
                  onAcceptInvitation={acceptWaveInvitation}
                  onDeclineInvitation={declineWaveInvitation}
                  onReorderWaves={handleReorderWaves}
                  onReorderCommunities={handleReorderCommunities}
                  onReorderChannels={handleReorderChannels}
                  onReorderChannelWaves={handleReorderChannelWaves}
                  onReorderCategories={handleReorderCategories}
                  waves={waves}
                  categories={waveCategories}
                  channels={communityChannels}
                  communities={instanceFeatures.communities === true ? myCommunities : []}
                  openContainer={openContainerValid ? openContainer : null}
                  onOpenContainer={setOpenContainer}
                  selectedWave={selectedWave}
                  onSelectWave={(wave, opts) => selectWave(wave, opts)}
                  onNewWave={() => setShowNewWave(true)}
                  showArchived={showArchived}
                  onToggleArchived={() => { setShowArchived(!showArchived); loadWaves(); }}
                  isMobile={isMobile}
                  waveNotifications={waveNotifications}
                  activeCalls={activeCalls}
                  onCategoryToggle={handleCategoryToggle}
                  onWaveMove={handleWaveMove}
                  onWavePin={handleWavePin}
                  onWaveMute={handleWaveMute}
                  onManageCategories={() => setCategoryManagementOpen(true)}
                  onWaveFile={handleWaveFile}
                  communitiesEnabled={instanceFeatures.communities === true}
                  voicePresence={voicePresence}
                  voiceStage={voiceStage}
                  currentVoiceChannelId={globalVoiceCall.voiceChannel?.channelId || null}
                  voiceConnecting={globalVoiceCall.connectionState === 'connecting'}
                  canModerateVoice={Boolean(globalVoiceCall.voiceChannel && globalVoiceCall.can?.moderate)}
                  onJoinVoice={voiceEnabled ? handleJoinVoice : null}
                  onLeaveVoice={() => globalVoiceCall.leaveCall()}
                  onModerateVoice={handleModerateVoice}
                  myUserId={user?.id}
                  onManageCommunities={(focus) => openCommunityPage(null, focus)}
                  onManageCommunity={(channel, focus) => openCommunityPage(channel.communityId, focus)}
                  onNewWaveIn={handleNewWaveIn}
                  ghostMode={ghostMode}
                  onToggleGhostProtocol={handleToggleGhostProtocol}
                  density={user?.preferences?.waveDensity}
                />
              </div>
            )}
            {/* Sidebar toggle button (desktop only) */}
            {!isMobile && (
              <div
                onClick={() => setSidebarCollapsed(prev => !prev)}
                title={`${sidebarCollapsed ? 'Expand the list' : 'Collapse to the rail'} (Ctrl+B)`}
                style={{
                  width: '16px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  cursor: 'pointer',
                  background: 'var(--bg-surface)',
                  borderRight: '1px solid var(--border-subtle)',
                  color: 'var(--text-muted)',
                  fontSize: '0.6rem',
                  flexShrink: 0,
                  userSelect: 'none',
                  transition: 'color 0.2s ease',
                }}
                onMouseEnter={(e) => { e.currentTarget.style.color = 'var(--accent-amber)'; e.currentTarget.style.background = 'var(--bg-hover)'; }}
                onMouseLeave={(e) => { e.currentTarget.style.color = 'var(--text-muted)'; e.currentTarget.style.background = 'var(--bg-surface)'; }}
              >
                {sidebarCollapsed ? '\u25B6' : '\u25C0'}
              </div>
            )}
            <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0, overflow: 'hidden' }}>
              {/* Tab bar (desktop only, when tabs exist or previewing; always on macOS for drag region) */}
              {!isMobile && (isElectronMac || openTabs.length > 0 || previewWave) && (
                <div style={{
                  display: 'flex',
                  alignItems: 'stretch',
                  background: 'var(--bg-base)',
                  borderBottom: (openTabs.length > 0 || previewWave) ? '1px solid var(--border-subtle)' : 'none',
                  overflowX: 'auto',
                  overflowY: 'hidden',
                  flexShrink: 0,
                  scrollbarWidth: 'thin',
                  minHeight: isElectronMac ? '30px' : undefined,
                }}>
                  {/* Preview pill — shown when viewing a wave without a tab */}
                  {previewWave && !activeTab && (
                    <div style={{
                      display: 'flex', alignItems: 'center', gap: '6px',
                      padding: '6px 10px', borderRight: '1px solid var(--border-subtle)',
                      flexShrink: 0,
                    }}>
                      <span style={{
                        color: 'var(--text-secondary)', fontSize: '0.75rem', fontFamily: 'monospace',
                        maxWidth: '140px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                      }}>
                        {previewWave.title || 'Untitled'}
                      </span>
                      <button
                        onClick={() => openWaveTab(previewWave)}
                        title="Open in tab"
                        style={{
                          padding: '2px 7px', background: 'var(--accent-amber)15',
                          border: '1px solid var(--accent-amber)60', color: 'var(--accent-amber)',
                          cursor: 'pointer', fontSize: '0.65rem', fontFamily: 'monospace', whiteSpace: 'nowrap',
                        }}
                      >
                        pin
                      </button>
                    </div>
                  )}
                  {openTabs.map(tab => {
                    const isActive = tab.id === activeTabId;
                    const notifInfo = waveNotifications[tab.waveId];
                    const waveData = waves.find(w => w.id === tab.waveId);
                    const unreadCount = notifInfo?.count || waveData?.unread_count || 0;
                    return (
                      <div
                        key={tab.id}
                        onClick={() => switchTab(tab.id)}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: '6px',
                          padding: '6px 12px',
                          cursor: 'pointer',
                          background: isActive ? 'var(--accent-amber)10' : 'transparent',
                          borderBottom: isActive ? '2px solid var(--accent-amber)' : '2px solid transparent',
                          color: isActive ? 'var(--accent-amber)' : 'var(--text-dim)',
                          fontSize: '0.75rem',
                          fontFamily: 'monospace',
                          whiteSpace: 'nowrap',
                          flexShrink: 0,
                          transition: 'background 0.15s ease',
                          maxWidth: '200px',
                        }}
                        onMouseEnter={(e) => { if (!isActive) e.currentTarget.style.background = 'var(--bg-hover)'; }}
                        onMouseLeave={(e) => { if (!isActive) e.currentTarget.style.background = 'transparent'; }}
                      >
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: '180px' }}>
                          {tab.title || 'Untitled'}
                        </span>
                        {!isActive && unreadCount > 0 && (
                          <span style={{
                            background: 'var(--accent-amber)',
                            color: 'var(--bg-base)',
                            borderRadius: '50%',
                            fontSize: '0.6rem',
                            fontWeight: 700,
                            minWidth: '16px',
                            height: '16px',
                            display: 'inline-flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                          }}>
                            {unreadCount > 99 ? '99+' : unreadCount}
                          </span>
                        )}
                        <span
                          onClick={(e) => { e.stopPropagation(); closeTab(tab.id); }}
                          title="Close tab"
                          style={{
                            cursor: 'pointer',
                            fontSize: '0.7rem',
                            color: 'var(--text-muted)',
                            padding: '0 2px',
                            lineHeight: 1,
                            borderRadius: '2px',
                          }}
                          onMouseEnter={(e) => { e.currentTarget.style.color = 'var(--accent-orange)'; e.currentTarget.style.background = 'var(--bg-hover)'; }}
                          onMouseLeave={(e) => { e.currentTarget.style.color = 'var(--text-muted)'; e.currentTarget.style.background = 'transparent'; }}
                        >
                          ×
                        </span>
                      </div>
                    );
                  })}
                  {/* macOS drag region — fills empty tab bar space so window is movable */}
                  {isElectronMac && (
                    <div style={{ flex: 1, WebkitAppRegion: 'drag', cursor: 'default', minWidth: 20 }} />
                  )}
                </div>
              )}
              {selectedWave && focusStack.length > 0 ? (
                // Focus View - showing focused ping and its replies
                <ErrorBoundary key={`focus-${focusStack[focusStack.length - 1]?.pingId}`}>
                  <FocusView
                    wave={selectedWave}
                    focusStack={focusStack}
                    onBack={handleFocusBack}
                    onClose={handleFocusClose}
                    onFocusDeeper={handleFocusDeeper}
                    fetchAPI={fetchAPI}
                    showToast={showToastMsg}
                    currentUser={user}
                    isMobile={isMobile}
                    sendWSMessage={sendWSMessage}
                    typingUsers={typingUsers[selectedWave?.id] || {}}
                    reloadTrigger={waveReloadTrigger}
                    onShowProfile={showProfile}
                    blockedUsers={blockedUsers}
                    mutedUsers={mutedUsers}
                    contacts={contacts}
                    onWaveUpdate={loadWaves}
                  />
                </ErrorBoundary>
              ) : selectedWave ? (
                // Normal Wave View + Thread Panel (v2.38.0)
                <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, overflow: 'hidden', position: 'relative' }}>
                  {/* Move mode banner (v2.39.0) */}
                  {moveSource && moveSource.waveId === selectedWave.id && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '6px 12px', background: 'var(--bg-surface)', borderBottom: '1px solid var(--accent-amber)', fontSize: '0.85rem', flexShrink: 0 }}>
                      <span style={{ color: 'var(--text-secondary)', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        Moving: "{moveSource.preview || '...'}"
                      </span>
                      <button onClick={() => handleCompleteMove(null)} style={{ background: 'none', border: '1px solid var(--accent-teal)', color: 'var(--accent-teal)', padding: '2px 8px', borderRadius: '4px', cursor: 'pointer', fontSize: '0.8rem', whiteSpace: 'nowrap' }}>Move to Root</button>
                      <button onClick={handleCancelMove} style={{ background: 'none', border: '1px solid var(--text-tertiary)', color: 'var(--text-tertiary)', padding: '2px 8px', borderRadius: '4px', cursor: 'pointer', fontSize: '0.8rem', whiteSpace: 'nowrap' }}>Cancel</button>
                    </div>
                  )}
                  <div style={{ display: 'flex', flex: 1, minHeight: 0, overflow: 'hidden' }}>
                  {/* On mobile, hide WaveView when thread panel is open */}
                  {!(isMobile && activeThread && activeThread.waveId === selectedWave.id) && (
                  <ErrorBoundary key={activeTab?.id || selectedWave.id}>
                    <WaveView wave={selectedWave} onBack={() => { if (activeTabId) closeTab(activeTabId); else setPreviewWaveId(null); loadWaves(); loadWaveNotifications(); setActiveThread(null); }}
                      fetchAPI={fetchAPI} showToast={showToastMsg} currentUser={user}
                      groups={groups} onWaveUpdate={loadWaves} isMobile={isMobile}
                      onNewWaveWithPeople={startWaveWithPeople}
                      sendWSMessage={sendWSMessage}
                      typingUsers={typingUsers[selectedWave?.id] || {}}
                      reloadTrigger={waveReloadTrigger}
                      contacts={contacts}
                      contactRequests={contactRequests}
                      sentContactRequests={sentContactRequests}
                      onRequestsChange={loadContactRequests}
                      onContactsChange={loadContacts}
                      blockedUsers={blockedUsers}
                      mutedUsers={mutedUsers}
                      onBlockUser={handleBlockUser}
                      onUnblockUser={handleUnblockUser}
                      onMuteUser={handleMuteUser}
                      onUnmuteUser={handleUnmuteUser}
                      onBlockedMutedChange={loadBlockedMutedUsers}
                      onShowProfile={showProfile}
                      onFocusPing={handleFocusPing}
                      onNavigateToWave={handleNavigateToWave}
                      scrollToMessageId={scrollToMessageId}
                      onScrollToMessageComplete={() => setScrollToMessageId(null)}
                      federationEnabled={federationEnabled}
                      // The banner says "a party is on": not needed while you're watching it (v2.157.0).
                      activeWatchParty={activeWatchParties[selectedWave?.id]?.id === watchPartyPlayer?.partyId ? null : activeWatchParties[selectedWave?.id]}
                      activeCall={activeCalls[selectedWave?.id]}
                      onJoinWatchParty={(partyId) => handleJoinWatchParty(selectedWave?.id, partyId)}
                      onEndWatchParty={handleEndWatchParty}
                      onOpenWatchParty={(partyId) => handleOpenWatchParty(selectedWave?.id, partyId)}
                      onWatchPartiesChange={loadActiveWatchParties}
                      onOpenThread={(msg, extra) => handleOpenThread(selectedWave.id, msg, extra)}
                      moveSource={moveSource}
                      onStartMove={handleStartMove}
                      onCompleteMove={handleCompleteMove}
                      onToggleMute={handleWaveMute} />
                  </ErrorBoundary>
                  )}
                  {activeThread && activeThread.waveId === selectedWave.id && (
                    <ThreadPanel
                      wave={selectedWave}
                      rootMessage={activeThread.rootMessage}
                      canRemovePings={!!activeThread.canRemovePings}
                      onClose={handleCloseThread}
                      fetchAPI={fetchAPI}
                      showToast={showToastMsg}
                      currentUser={user}
                      isMobile={isMobile}
                      sendWSMessage={sendWSMessage}
                      typingUsers={typingUsers[selectedWave?.id] || {}}
                      reloadTrigger={waveReloadTrigger}
                      onShowProfile={showProfile}
                      blockedUsers={blockedUsers}
                      mutedUsers={mutedUsers}
                      contacts={contacts}
                      onWaveUpdate={loadWaves}
                      moveSource={moveSource}
                      onStartMove={handleStartMove}
                      onCompleteMove={handleCompleteMove}
                    />
                  )}
                  </div>
                </div>
              ) : !isMobile && (
                <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--border-primary)' }}>
                  <div style={{ textAlign: 'center' }}>
                    <div style={{ fontSize: '4rem', marginBottom: '16px' }}>◎</div>
                    <div>Select a {T.wave} or create a new one</div>
                  </div>
                </div>
              )}
            </div>
          </>
        )}

        {activeView === 'feed' && instanceFeatures.videoFeed !== false && (
          <VideoFeedView
            fetchAPI={fetchAPI}
            showToast={showToastMsg}
            onNavigateToWave={(wave) => {
              openWaveTab(wave);
              setActiveView('waves');
            }}
            onShowProfile={showProfile}
            isMobile={isMobile}
            currentUser={user}
          />
        )}

        {activeView === 'people' && (
          <PeopleView
            key={`people-${peopleOpenCount}`}
            initialTab={peopleTab || 'contacts'}
            onCall={placeCall}
            missedCalls={missedCalls}
            onCallsSeen={markCallsSeen}
            callsVersion={callsVersion}
            isMobile={isMobile}
            onNewWaveWithGroup={(groupId) => { setNewWaveContainer(null); setNewWaveGroupId(groupId); setShowNewWave(true); }}
            contacts={contacts}
            groups={groups}
            fetchAPI={fetchAPI}
            showToast={showToastMsg}
            onContactsChange={loadContacts}
            contactRequests={contactRequests}
            sentContactRequests={sentContactRequests}
            onRequestsChange={loadContactRequests}
            onShowProfile={showProfile}
            onGroupsChange={loadGroups}
            groupInvitations={groupInvitations}
            onInvitationsChange={loadGroupInvitations}
          />
        )}

        {activeView === 'calendar' && (
          <CalendarView
            fetchAPI={fetchAPI}
            showToast={showToastMsg}
            currentUser={user}
            isMobile={isMobile}
            waves={waves}
          />
        )}

        {activeView === 'community' && communityPanelFor && (
          <CommunityPanel
            key={`${communityPanelFor.communityId || 'all'}:${communityPanelFor.focus || ''}`}
            fetchAPI={fetchAPI}
            showToast={showToastMsg}
            initialCommunityId={communityPanelFor.communityId}
            focus={communityPanelFor.focus}
            voiceEnabled={voiceEnabled}
            isMobile={isMobile}
            onClose={closeCommunityPage}
            onChanged={() => { loadCommunityChannels(); loadWaves(); }}
          />
        )}

        {activeView === 'settings' && (
          <ProfileSettings user={user} fetchAPI={fetchAPI} showToast={showToastMsg} onUserUpdate={updateUser} onLogout={logout} federationRequestsRefresh={federationRequestsRefresh} onNotifPrefsChange={updateNotifPrefs} onBlockedMutedChange={loadBlockedMutedUsers} />
        )}
      </main>

      {/* Footer - hidden on mobile (using bottom nav instead) */}
      {!isMobile && (
        <footer style={{
          padding: '8px 8px', background: 'var(--bg-base)', borderTop: '1px solid var(--border-subtle)',
          display: 'flex', justifyContent: 'space-between', fontSize: '0.6rem', fontFamily: 'monospace', flexWrap: 'wrap', gap: '4px',
        }}>
          <div style={{ color: 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: '6px' }}>
            <span><span style={{ color: 'var(--accent-green)' }}>●</span> ENCRYPTED</span>
            <span><span style={{ color: apiConnected ? 'var(--accent-green)' : 'var(--accent-orange)' }}>●</span> API</span>
            <span><span style={{ color: wsConnected ? 'var(--accent-green)' : 'var(--accent-orange)' }}>●</span> LIVE</span>
          </div>
          <div style={{ color: 'var(--text-muted)', fontStyle: 'italic' }}>{footerTagline}</div>
        </footer>
      )}

      {/* Bottom Navigation - mobile only */}
      {isMobile && (
        <BottomNav
          features={instanceFeatures}
          activeView={activeView}
          onNavigate={(view) => {
            if (view === 'search') {
              setShowSearch(true);
            } else {
              // WAVES again, with nothing open over the list, goes home from a
              // Community's panel (v2.125.0).
              if (view === 'waves' && activeView === 'waves' && !selectedWave) setOpenContainer(null);
              setActiveView(view);
              // Mobile shows the list OR a wave, never both, so leaving a view has
              // to drop the open wave entirely. Clearing tabs is not enough:
              // tapping a wave sets previewWaveId (the default navigation mode) and
              // opens no tab, so without this the wave survived the navigation and
              // WAVES appeared to do nothing.
              setOpenTabs([]);
              setActiveTabId(null);
              setPreviewWaveId(null);
              setFocusStack([]);
              setActiveThread(null);
              loadWaves();
              loadWaveNotifications();
            }
          }}
          unreadCount={waves.reduce((sum, w) => sum + (w.unread_count || 0), 0)}
          pendingContacts={contactRequests.length}
          pendingGroups={groupInvitations.length}
        />
      )}

      <NewWaveModal isOpen={showNewWave}
        onClose={() => { setShowNewWave(false); setNewWaveContainer(null); setNewWaveGroupId(null); setNewWaveTravellers(null); }}
        containerLabel={newWaveContainer?.label || null}
        inChannel={!!newWaveContainer?.channelId}
        initialGroupId={newWaveGroupId}
        initialTravellers={newWaveTravellers}
        canOpenToServer={canAccess(user, 'moderator')}
        onCreate={handleCreateWave} contacts={contacts} groups={groups} federationEnabled={federationEnabled} />

      {showSearch && (
        <SearchModal
          onClose={() => setShowSearch(false)}
          fetchAPI={fetchAPI}
          showToast={showToastMsg}
          onSelectMessage={handleSearchResultClick}
          isMobile={isMobile}
        />
      )}

      {instanceFeaturesLoaded && instanceFeatures.communities && (
        <OwnershipOffers fetchAPI={fetchAPI} showToast={showToastMsg} isMobile={isMobile}
          onChanged={() => { loadCommunityChannels(); loadWaves(); }} />
      )}

      <CategoryManagementModal
        isOpen={categoryManagementOpen}
        onClose={() => setCategoryManagementOpen(false)}
        categories={waveCategories}
        fetchAPI={fetchAPI}
        showToast={showToastMsg}
        onCategoriesChange={loadCategories}
        isMobile={isMobile}
      />

      <UserProfileModal
        isOpen={!!profileOf}
        onClose={() => setProfileOf(null)}
        userId={profileOf?.id}
        nodeName={profileOf?.nodeName || null}
        currentUser={user}
        fetchAPI={fetchAPI}
        showToast={showToastMsg}
        contacts={contacts}
        blockedUsers={blockedUsers}
        mutedUsers={mutedUsers}
        onCall={placeCall}
        onAddContact={async (userId, name) => {
          try {
            await fetchAPI('/contacts/request', { method: 'POST', body: { toUserId: userId } });
            showToastMsg(`Contact request sent to ${name}`, 'success');
            loadContactRequests();
          } catch (e) {
            showToastMsg(e.message || formatError('Failed to send contact request'), 'error');
          }
        }}
        onBlock={async (userId, name, nodeName) => {
          if (await handleBlockUser(userId, nodeName)) {
            showToastMsg(`Blocked ${name}`, 'success');
          }
        }}
        onMute={async (userId, name, nodeName) => {
          if (await handleMuteUser(userId, nodeName)) {
            showToastMsg(`Muted ${name}`, 'success');
          }
        }}
        onFollow={async (userId, name, nodeName) => {
          try {
            await fetchAPI('/contacts/follow', { method: 'POST', body: { userId, nodeName } });
            showToastMsg(`Now following ${name}`, 'success');
            loadContacts();
          } catch (e) {
            showToastMsg(e.message || formatError('Failed to follow user'), 'error');
          }
        }}
        onUnfollow={async (userId, name, nodeName) => {
          try {
            await fetchAPI(`/contacts/follow/${encodeURIComponent(userId)}${nodeQuery(nodeName)}`, { method: 'DELETE' });
            showToastMsg(`Unfollowed ${name}`, 'success');
            loadContacts();
          } catch (e) {
            showToastMsg(e.message || formatError('Failed to unfollow user'), 'error');
          }
        }}
        onNavigateToWave={(waveId, scrollToMessageId) => {
          const wave = waves.find(w => w.id === waveId);
          if (wave) {
            openWaveTab(wave);
            setActiveView('waves');
          } else {
            // Wave not in list (profile wave), fetch and navigate
            fetchAPI(`/waves/${waveId}`).then(waveData => {
              openWaveTab({ id: waveData.id, title: waveData.title });
              if (scrollToMessageId) setScrollToMessageId(scrollToMessageId);
              setActiveView('waves');
            }).catch(() => showToastMsg(formatError(`Failed to open ${T.wave}`), 'error'));
          }
        }}
        isMobile={isMobile}
      />

      {toast && <Toast message={toast.message} type={toast.type} duration={toast.duration} dismissible={toast.dismissible} onClose={() => setToast(null)} />}

      {/* Alert Detail Modal */}
      <AlertDetailModal
        alert={selectedAlert}
        onClose={() => setSelectedAlert(null)}
        onDismiss={handleDismissAlert}
        isMobile={isMobile}
      />

      {showGhostProtocol && (
        <GhostProtocolModal
          isOpen={showGhostProtocol}
          onClose={() => { setShowGhostProtocol(false); answerGhostAsk(false); }}
          onVerified={() => { if (!answerGhostAsk(true)) handleGhostVerified(); }}
          fetchAPI={fetchAPI}
          showToast={showToastMsg}
          isMobile={isMobile}
          hasPin={ghostHasPin}
        />
      )}

      {/* Calendar reminder persistent alerts (v2.47.0) */}
      <CalendarReminderAlert
        reminders={calendarReminders}
        onDismiss={id => setCalendarReminders(prev => prev.filter(r => r.id !== id))}
        onOpen={(r) => {
          if (!r.waveId) return;
          const wave = waves.find(w => w.id === r.waveId) || { id: r.waveId, title: r.eventTitle };
          setActiveView('waves');
          openWaveTab(wave);
          setCalendarReminders(prev => prev.filter(x => x.id !== r.id));
        }}
      />

      {/* PWA Components */}
      <OfflineIndicator />
      <VersionMismatchBanner serverVersion={serverVersion} clientVersion={VERSION} />
      <InstallPrompt isMobile={isMobile} />
      <UploadProgress />

      {/* Direct calls (v2.145.0): the ring, the ringback, and back into a call after a reload. */}
      <IncomingCallScreen
        call={globalVoiceCall.incomingCall}
        onAnswer={(withVideo) => voiceCallService.answerCall(withVideo)}
        onDecline={() => voiceCallService.declineCall()}
      />
      <RingbackTone active={globalVoiceCall.directCall?.state === 'ringing' && globalVoiceCall.directCall?.direction === 'outgoing'} />
      {!globalVoiceCall.directCall && (
        <InterruptedCallBar
          call={globalVoiceCall.interruptedCall}
          onRejoin={() => voiceCallService.rejoinCall()}
          onEnd={() => voiceCallService.dismissInterruptedCall(true)}
        />
      )}

      {/* Docked Call Window - persists across navigation (v2.6.1) */}
      {globalVoiceCall.connectionState !== 'disconnected' && (
        <React.Suspense fallback={null}>
          <DockedCallWindow
            voiceCall={globalVoiceCall}
            isMobile={isMobile}
            user={user}
          />
        </React.Suspense>
      )}

      {/* Watch Party Player Modal (v2.14.0) */}
      {watchPartyPlayer && activeWatchParties[watchPartyPlayer.waveId]?.id === watchPartyPlayer.partyId && (
        <WatchPartyPlayer
          party={activeWatchParties[watchPartyPlayer.waveId]}
          currentUserId={user?.id}
          onCommand={(command, position) => sendWSMessage({ type: 'watch_party_command', partyId: watchPartyPlayer.partyId, command, position })}
          onHeartbeat={(playbackPosition, isPlaying) => sendWSMessage({ type: 'watch_party_sync', partyId: watchPartyPlayer.partyId, playbackPosition, isPlaying })}
          onLeave={handleLeaveWatchParty}
          onEnd={() => handleEndWatchParty(watchPartyPlayer.partyId)}
          isMobile={isMobile}
        />
      )}
    </div>
  );
}

// ============ PUBLIC PING VIEW (for shared links) ============
export default MainApp;
