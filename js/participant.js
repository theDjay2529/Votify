/* ============================================================
   VOTIFY: Participant Logic (V2)
   Full realtime sync with host queue, paused room support,
   fixed syncChannel scope, and exact queue parity.
   ============================================================ */

import { supabase } from './supabase-config.js';
import { getOrCreateGuestToken, getUser } from './auth.js';
import { getRoom, joinRoom, removeParticipant, isParticipantBanned } from './rooms.js';
import { escapeHtml, thumbImg, netScore, sortQueue, showToast, searchSkeleton, searchYouTube, updateList, swapText, ICONS } from './ui.js';
import { castUpvote, castDownvote, removeVote, submitSkipVote, getVoteForItem, getSkipVoteCount, handleReloadLocalCleanups, syncLocalStateFromDB } from './voting.js';

// ── State ──
let roomCode = null;
let roomData = null;
let participantToken = null; // private, works like a password
let participantId = null;    // public, what the host's list and kicks use
let displayName = 'Guest';
let isGuest = true;
let queue = [];
let currentSong = null;
let presenceCount = 1;
let searchTimeout = null;
let syncChannel = null; // MODULE-LEVEL — shared by all functions
let roomIsPaused = false;
let listenPlayer = null;
let isListenPlayerReady = false;
let isListeningActive = false;
let lastSongUpdatedAt = 0;
let playbackOffset = parseFloat(localStorage.getItem('votify_playback_offset') || '0.25');
let lastPlaybackPayload = null;
let lastPlaybackPayloadReceivedTime = 0;
// Auto-resync: recent differences from the host, and when it may next jump
let recentDrifts = [];
let nextAutoSeekAt = 0;
let autoSeeks = 0;         // small corrections made during this song
let seekCost = 0;          // how far behind this device lands after a jump
let measureSeek = false;

// ── DOM Elements ──
const searchInput     = document.getElementById('search-input');
const searchClear     = document.getElementById('search-clear');
const searchSpinner   = document.getElementById('search-spinner');
const resultsList     = document.getElementById('results-list');
const resultsSection  = document.getElementById('results-section');
const queueList       = document.getElementById('queue-list');
const queueEmpty      = document.getElementById('queue-empty');
const queueBadge      = document.getElementById('queue-badge');
const nowPlayingMini  = document.getElementById('now-playing-mini');
const npmTitle        = document.getElementById('npm-title');
const skipBtn         = document.getElementById('btn-skip-vote');
const skipText        = document.getElementById('skip-vote-text');
const identityModal   = document.getElementById('identity-modal');
const statusModal     = document.getElementById('status-modal');
const reconnectBanner = document.getElementById('reconnect-banner');
const headerRoom      = document.getElementById('p-header-room');
const listenPanel     = document.getElementById('listen-panel');
const listenStatus    = document.getElementById('listen-status');
const btnStartListening = document.getElementById('btn-start-listening');
const btnResyncAudio  = document.getElementById('btn-resync-audio');
const listenVolume    = document.getElementById('listen-volume');
const listenAudioContainer = document.getElementById('listen-audio-container');
const offsetControlPanel = document.getElementById('offset-control-panel');
const btnOffsetMinus = document.getElementById('btn-offset-minus');
const btnOffsetPlus = document.getElementById('btn-offset-plus');
const offsetValueDisplay = document.getElementById('offset-value-display');

// ── Init ─────────────────────────────────────────────────────
async function init() {
  const params = new URLSearchParams(window.location.search);
  // Google sign-in comes back without the room, so the join page saved it
  roomCode = (params.get('room') || sessionStorage.getItem('votify_join_room'))?.toUpperCase();

  if (!roomCode) {
    window.location.replace('join.html');
    return;
  }

  // 1. Validate room (returns active OR paused)
  roomData = await getRoom(roomCode);
  if (!roomData) {
    showStatusModal(ICONS.door, 'Room not found', 'This room code is invalid or the session has ended.');
    return;
  }

  if (headerRoom) headerRoom.textContent = roomData.name;

  // 2. Resolve identity
  await resolveIdentity(params);

  sessionStorage.removeItem('votify_join_room');
  if (!params.get('room')) window.history.replaceState(null, '', `participant.html?room=${roomCode}`);

  // 3. Join. The database checks the PIN and bans.
  if (!await enterRoom()) return;

  // 4. Handle paused state
  if (roomData.status === 'paused') {
    roomIsPaused = true;
    showPausedBanner(true);
  }

  // 5. Show skeleton loader while loading queue
  renderQueueSkeleton();
  await refreshQueue();

  // 6. Realtime
  setupRealtime();
  setupListenTogetherParticipant();

  // 7. Cleanup on unload
  window.addEventListener('pagehide', handlePageHide);
  window.addEventListener('beforeunload', handlePageHide);
  // Coming back with the browser's back button restores a page that already left
  window.addEventListener('pageshow', (e) => { if (e.persisted) window.location.reload(); });

  if (!roomIsPaused) {
    showToast(`Joined ${roomData.name}`, 'success');
  }

  // Handle Back Gesture / Back Button
  window.history.pushState({ page: 'room' }, '');
  window.addEventListener('popstate', (e) => {
    // If search results are visible, close them first
    if (!resultsSection.classList.contains('hidden')) {
      resultsSection.classList.add('hidden');
      searchInput.value = '';
      searchClear.classList.add('hidden');
      resultsList.innerHTML = '';
      window.history.pushState({ page: 'room' }, '');
      return;
    }

    // Otherwise, show leave confirmation
    showLeaveConfirm();
  });
}

// Joins (or rejoins) the room. Returns false if this person can't come in.
async function enterRoom() {
  let result;
  try {
    result = await joinRoom(roomCode, participantToken, displayName, isGuest);
  } catch (err) {
    console.error('[Votify] Join error:', err);
    showStatusModal(ICONS.door, 'Could not join', 'Something went wrong while joining. Refresh the page to try again.');
    return false;
  }
  if (result.status === 'ok') {
    participantId = result.participant_id;
    return true;
  }
  if (result.status === 'pin_required') {
    window.location.replace(`join.html?room=${roomCode}`);
  } else if (result.status === 'banned') {
    showStatusModal(ICONS.block, 'Removed', 'You have been removed from this room by the host.');
  } else {
    showStatusModal(ICONS.door, 'Room not found', 'This room code is invalid or the session has ended.');
  }
  return false;
}

// Runs an action, rejoining once if the database no longer has this person in
// the room. That can happen when a refresh and the old page's goodbye cross.
async function asMember(action) {
  try {
    return await action();
  } catch (err) {
    if (!err.message?.startsWith('You are not in this room')) throw err;
    if (!await enterRoom()) throw err;
    return action();
  }
}

function showLeaveConfirm() {
  const modal = document.getElementById('leave-confirm-modal');
  modal.classList.remove('hidden');
  
  const stayBtn = document.getElementById('btn-stay-room');
  const leaveBtn = document.getElementById('btn-leave-room');

  const onStay = () => {
    modal.classList.add('hidden');
    window.history.pushState({ page: 'room' }, '');
    stayBtn.removeEventListener('click', onStay);
    leaveBtn.removeEventListener('click', onLeave);
  };

  const onLeave = async () => {
    leaveBtn.disabled = true;
    await leaveRoom();
    window.location.replace('join.html');
  };

  stayBtn.addEventListener('click', onStay);
  leaveBtn.addEventListener('click', onLeave);
}

async function leaveRoom() {
  if (!roomData?.id || !participantToken) return;

  await removeParticipant(roomData.id, participantToken);

  if (syncChannel) {
    try {
      if (syncChannel.send) {
        await syncChannel.send({ type: 'broadcast', event: 'participant_left', payload: { participant_id: participantId } });
      }
    } catch (err) {
      console.warn('[Votify] Failed to broadcast leave event:', err);
    }

    try {
      await syncChannel.untrack();
    } catch (err) {
      console.warn('[Votify] Failed to untrack presence:', err);
    }
  }

  participantToken = null;
}

function handlePageHide() {
  if (!roomData?.id || !participantToken) return;
  leaveRoom().catch(() => {
    /* best-effort cleanup */
  });
}

// ── Paused Banner ─────────────────────────────────────────────
function setupListenTogetherParticipant() {
  if (roomData.mode !== 'listen_together') return;
  listenPanel?.classList.remove('hidden');

  btnStartListening?.addEventListener('click', startListening);
  
  // Set initial display of offset
  if (offsetValueDisplay) {
    offsetValueDisplay.textContent = (playbackOffset >= 0 ? '+' : '') + playbackOffset.toFixed(2) + 's';
  }

  // Resync button expands menu and triggers immediate sync
  btnResyncAudio?.addEventListener('click', () => {
    if (offsetControlPanel && offsetControlPanel.classList.contains('hidden')) {
      offsetControlPanel.classList.remove('hidden');
    }
    triggerImmediateSync();
  });

  // Manual Offset adjustments
  btnOffsetMinus?.addEventListener('click', () => {
    playbackOffset -= 0.25;
    localStorage.setItem('votify_playback_offset', playbackOffset);
    if (offsetValueDisplay) {
      offsetValueDisplay.textContent = (playbackOffset >= 0 ? '+' : '') + playbackOffset.toFixed(2) + 's';
    }
    highlightResyncButton();
  });

  btnOffsetPlus?.addEventListener('click', () => {
    playbackOffset += 0.25;
    localStorage.setItem('votify_playback_offset', playbackOffset);
    if (offsetValueDisplay) {
      offsetValueDisplay.textContent = (playbackOffset >= 0 ? '+' : '') + playbackOffset.toFixed(2) + 's';
    }
    highlightResyncButton();
  });

  listenVolume?.addEventListener('input', (e) => {
    if (listenPlayer && isListenPlayerReady) {
      listenPlayer.setVolume(e.target.value);
    }
  });
}

function highlightResyncButton() {
  btnResyncAudio?.classList.add('needs-resync');
}

function clearResyncHighlight() {
  btnResyncAudio?.classList.remove('needs-resync');
}

function triggerImmediateSync() {
  if (!lastPlaybackPayload || !isListeningActive || !isListenPlayerReady || !listenPlayer) {
    setListenStatus('Playback not active or player not ready.');
    return;
  }
  if (lastPlaybackPayload.songId !== currentSong?.id) return;

  if (lastPlaybackPayload.isPlaying) {
    // High precision correction: add age of the last payload to the current playback sync point
    const payloadAgeSeconds = (Date.now() - lastPlaybackPayloadReceivedTime) / 1000;
    const expectedTime = lastPlaybackPayload.currentTime + payloadAgeSeconds + 0.05 + playbackOffset;
    
    listenPlayer.seekTo(expectedTime, true);
    if (listenPlayer.getPlayerState() !== YT.PlayerState.PLAYING) {
      listenPlayer.playVideo();
    }
    setListenStatus('Playing in sync with host.');
  } else {
    if (listenPlayer.getPlayerState() === YT.PlayerState.PLAYING) {
      listenPlayer.pauseVideo();
      setListenStatus('Host paused playback.');
    }
  }
  clearResyncHighlight();
}

function resetAutoResync() {
  recentDrifts = [];
  nextAutoSeekAt = 0;
  autoSeeks = 0;
  measureSeek = false;
}

/**
 * Jump to the host's position only when really out of step. Every jump makes
 * YouTube rebuffer, which is heard as a gap, so one late message isn't enough.
 */
function autoResync(expectedTime, myTime) {
  if (listenPlayer.getPlayerState() === YT.PlayerState.BUFFERING) {
    recentDrifts = [];
    return;
  }
  const drift = expectedTime - myTime;

  // Far off: just joined, or the host skipped within the song. Once playing,
  // the next message has to agree, because this one may just be late.
  if (Math.abs(drift) > 2 && !(Math.abs(recentDrifts.at(-1)) <= 2)) {
    recentDrifts = [];
    measureSeek = true;
    listenPlayer.seekTo(expectedTime + seekCost, true);
    return;
  }

  recentDrifts.push(drift);
  if (recentDrifts.length > 5) recentDrifts.shift();
  if (recentDrifts.length < 5) return;
  const usual = [...recentDrifts].sort((a, b) => a - b)[2];

  if (measureSeek) {
    measureSeek = false;
    seekCost = Math.min(1.5, Math.max(0, seekCost + usual));
  }
  // If two jumps didn't bring us within 0.4s, more of them only add gaps
  if (Math.abs(usual) <= (autoSeeks < 2 ? 0.4 : 1) || Date.now() < nextAutoSeekAt) return;

  // Aim ahead by what the jump costs, and wait longer before each new try
  listenPlayer.seekTo(expectedTime + seekCost, true);
  recentDrifts = [];
  measureSeek = true;
  nextAutoSeekAt = Date.now() + Math.min(10000 * 2 ** autoSeeks, 300000);
  autoSeeks++;
}

function onListenConnected() {
  isListenPlayerReady = true;
  isListeningActive = true;
  resetAutoResync();
  listenPlayer.setVolume(listenVolume?.value ?? 100);
  btnStartListening.textContent = 'Stop Listening';
  btnStartListening.classList.add('active-listen');
  btnStartListening.disabled = false;
  if (btnResyncAudio) btnResyncAudio.disabled = false;
  setListenStatus('Connected. Waiting for host playback.');
  if (currentSong) {
    // Load at the host's position, so the song doesn't start from the beginning
    const last = lastPlaybackPayload;
    let startAt = 0;
    if (last?.songId === currentSong.id) {
      const age = last.isPlaying ? (Date.now() - lastPlaybackPayloadReceivedTime) / 1000 : 0;
      startAt = Math.max(0, last.currentTime + age + 0.05 + playbackOffset + (last.isPlaying ? seekCost : 0));
    }
    listenPlayer.loadVideoById(currentSong.youtube_id, startAt);
    listenPlayer.pauseVideo();
  }
}

let connectAttempt = 0;

async function startListening() {
  if (isListeningActive && isListenPlayerReady) {
    isListeningActive = false;
    listenPlayer.stopVideo();
    btnStartListening.textContent = 'Start Listening';
    btnStartListening.classList.remove('active-listen');
    btnStartListening.disabled = false;
    setListenStatus('Audio stopped. Click to resume.');
    return;
  }

  // Reuse the player: a second one on the same element never becomes ready
  if (listenPlayer && isListenPlayerReady) {
    onListenConnected();
    return;
  }

  btnStartListening.disabled = true;
  btnStartListening.textContent = 'Connecting...';

  // Give the button back if YouTube doesn't answer
  const attempt = ++connectAttempt;
  setTimeout(() => {
    if (isListenPlayerReady) return;
    connectAttempt++;
    listenPlayer?.destroy?.();
    listenPlayer = null;
    isListeningActive = false;
    btnStartListening.textContent = 'Start Listening';
    btnStartListening.disabled = false;
    setListenStatus('Could not connect. Please try again.', true);
  }, 12000);
  
  if (!window.YT || !window.YT.Player) {
    await new Promise(r => {
      const interval = setInterval(() => {
        if (window.YT && window.YT.Player) { clearInterval(interval); r(); }
      }, 100);
    });
    if (attempt !== connectAttempt) return; // gave up while YouTube was loading
  }

  isListeningActive = true;
  
  listenPlayer = new YT.Player('listen-yt-container', {
    height: '0',
    width: '0',
    playerVars: {
      autoplay: 1,
      controls: 0,
      disablekb: 1,
      fs: 0,
      playsinline: 1
    },
    events: {
      onReady: onListenConnected,
      onError: (e) => {
        console.error('[Votify] Participant player error:', e.data);
        setListenStatus('Error loading audio. Will retry next song.', true);
      }
    }
  });
}

function setListenStatus(text, isError = false) {
  if (!listenStatus) return;
  listenStatus.textContent = text;
  listenStatus.style.color = isError ? 'var(--danger)' : '';
}

function showPausedBanner(visible) {
  // Toggle V2 Pause Overlay
  const overlay = document.getElementById('pause-overlay');
  if (overlay) overlay.classList.toggle('visible', visible);

  // Disable search input when paused
  if (searchInput) searchInput.disabled = visible;
  if (skipBtn) skipBtn.disabled = visible;
  if (roomData?.mode === 'listen_together' && visible) {
    setListenStatus('Room paused. Audio will resume when the host returns.');
  }
}

// ── Identity ─────────────────────────────────────────────────
async function resolveIdentity(params) {
  // Someone who chose "Continue as guest" stays a guest even if signed in
  const urlName = params.get('name');
  if (urlName && params.get('guest') === '1') {
    participantToken = getOrCreateGuestToken();
    displayName = urlName;
    isGuest = true;
    return;
  }

  const user = await getUser();
  if (user) {
    participantToken = user.id;
    // Use profile username if available, fallback to name from metadata
    const { data: profile } = await supabase.from('profiles').select('username').eq('id', user.id).maybeSingle();
    displayName = profile?.username || user.user_metadata?.full_name || user.email.split('@')[0];
    isGuest = false;
    return;
  }

  const saved = localStorage.getItem('votify_p_name');
  if (saved) {
    participantToken = getOrCreateGuestToken();
    displayName = saved;
    isGuest = true;
    return;
  }

  return new Promise((resolve) => {
    identityModal.classList.remove('hidden');
    document.getElementById('identity-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const val = document.getElementById('p-identity-name').value.trim();
      if (!val) return;
      displayName = val;
      participantToken = getOrCreateGuestToken();
      isGuest = true;
      localStorage.setItem('votify_p_name', displayName);
      identityModal.classList.add('hidden');
      resolve();
    });
  });
}

// ── Queue ─────────────────────────────────────────────────────
async function refreshQueue() {
  try {
    const { data, error } = await supabase
      .from('queue')
      .select('*')
      .eq('room_id', roomData.id)
      .eq('played', false);

    if (error) throw error;
    queue = sortQueue(data || []);
    const allActiveIds = queue.map(s => s.id);
    if (currentSong) {
      allActiveIds.push(currentSong.id);
    }
    await syncLocalStateFromDB(allActiveIds, participantToken);
    renderQueue();
  } catch (err) {
    console.error('[Votify] Queue error:', err);
  }
}

function renderQueueSkeleton() {
  queueEmpty.classList.add('hidden');
  queueList.innerHTML = Array(4).fill(`
    <div class="queue-card">
      <div class="skeleton queue-card-thumb"></div>
      <div class="queue-card-info">
        <div class="skeleton skeleton-text"></div>
        <div class="skeleton skeleton-text short"></div>
      </div>
    </div>
  `).join('');
}

function renderQueue() {
  // Exclude currentSong from queue list (shown as Now Playing)
  const upNext = currentSong ? queue.filter(s => s.id !== currentSong.id) : queue;
  if (queueBadge) queueBadge.textContent = upNext.length;

  if (upNext.length === 0) {
    queueEmpty.classList.remove('hidden');
    queueList.innerHTML = '';
    return;
  }

  queueEmpty.classList.add('hidden');

  updateList(queueList, upNext.map((song) => {
    const myVote = getVoteForItem(song.id);
    const net = netScore(song);
    const scoreClass = net > 0 ? 'pos' : net < 0 ? 'neg' : '';
    const off = roomIsPaused ? 'disabled' : '';
    return `
      <div class="queue-card" data-id="${song.id}">
        ${thumbImg(song, 'queue-card-thumb')}
        <div class="queue-card-info">
          <div class="queue-card-title">${escapeHtml(song.title)}</div>
          <div class="queue-card-added">${escapeHtml(song.added_by || 'Unknown')}</div>
        </div>
        <div class="vote-controls">
          <button class="vote-btn ${myVote === 'up' ? 'voted-up' : ''}" data-id="${song.id}" data-action="up" aria-label="Vote up" aria-pressed="${myVote === 'up'}" ${off}>${ICONS.up}</button>
          <span class="vote-score ${scoreClass}">${net}</span>
          <button class="vote-btn ${myVote === 'down' ? 'voted-down' : ''}" data-id="${song.id}" data-action="down" aria-label="Vote down" aria-pressed="${myVote === 'down'}" ${off}>${ICONS.down}</button>
        </div>
      </div>
    `;
  }).join(''));

  queueList.querySelectorAll('.vote-btn').forEach(btn => {
    btn.addEventListener('click', handleVote);
  });
}

// ── Voting ────────────────────────────────────────────────────
function showVoteNow(btn, action, myVote) {
  const controls = btn.closest('.vote-controls');
  const score = controls.querySelector('.vote-score');
  const value = { up: 1, down: -1 };
  const next = myVote === action ? null : action;
  const total = Number(score.textContent.replace('−', '-')) + (value[next] || 0) - (value[myVote] || 0);
  score.textContent = total;
  score.classList.toggle('neg', total < 0);
  controls.querySelector('[data-action="up"]').classList.toggle('voted-up', next === 'up');
  controls.querySelector('[data-action="down"]').classList.toggle('voted-down', next === 'down');
}

async function handleVote(e) {
  if (roomIsPaused) { showToast('Session is paused by host.', 'info'); return; }
  const btn    = e.currentTarget;
  const id     = btn.dataset.id;
  const action = btn.dataset.action;
  const myVote = getVoteForItem(id);

  btn.disabled = true;
  showVoteNow(btn, action, myVote); // straight away; the real count follows
  try {
    if (myVote === action) {
      await asMember(() => removeVote(id, participantToken));
    } else if (action === 'up') {
      await asMember(() => castUpvote(id, participantToken));
    } else {
      await asMember(() => castDownvote(id, participantToken));
    }
    await refreshQueue();
    if (syncChannel) syncChannel.send({ type: 'broadcast', event: 'queue_update', payload: {} });
  } catch (err) {
    showToast(err.message || 'Vote failed', 'error');
    refreshQueue(); // puts the real vote back
  } finally {
    btn.disabled = false;
  }
}

// ── Skip ──────────────────────────────────────────────────────
async function handleSkipVote() {
  if (!currentSong || roomIsPaused) return;
  skipBtn.disabled = true;
  try {
    await asMember(() => submitSkipVote(roomData.id, currentSong.id, participantToken));
    showToast('Skip vote recorded!', 'success');
    updateSkipProgress();
    if (syncChannel) syncChannel.send({ type: 'broadcast', event: 'skip_update', payload: {} });
  } catch (err) {
    showToast(err.message || 'Already voted to skip', 'error');
    skipBtn.disabled = false;
  }
}

async function updateSkipProgress() {
  if (!currentSong || !skipText) return;
  const count = await getSkipVoteCount(roomData.id, currentSong.id);
  const threshold = Math.ceil(presenceCount / 2);
  skipText.textContent = `${count} of ${threshold}`;
}

// ── Now Playing Sync ──────────────────────────────────────────
function syncWithPresence() {
  if (!syncChannel) return;
  const state = syncChannel.presenceState();
  const presences = Object.values(state).flat();
  const hosts = presences.filter(p => p.isHost);
  
  if (hosts.length > 0) {
    hosts.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    const host = hosts[0];
    if (host.currentSong !== undefined) {
      updateNowPlaying(host.currentSong, host.updatedAt);
    }
  } else {
    refreshQueue();
  }
}

function updateNowPlaying(song, updatedAt = 0) {
  // Prevent older ghost presence objects from reverting the song
  if (updatedAt && updatedAt < lastSongUpdatedAt) return;
  if (updatedAt) lastSongUpdatedAt = updatedAt;
  else lastSongUpdatedAt = Date.now();

  if (!song) {
    nowPlayingMini.classList.add('hidden');
    currentSong = null;
    if (isListeningActive && isListenPlayerReady) listenPlayer.stopVideo();
    renderQueue();
    return;
  }
  const changed = currentSong?.id !== song.id;
  currentSong = song;
  nowPlayingMini.classList.remove('hidden');
  if (npmTitle) swapText(npmTitle, song.title);
  if (skipBtn) skipBtn.disabled = roomIsPaused;
  updateSkipProgress();

  if (changed && isListeningActive && isListenPlayerReady) {
    resetAutoResync();
    listenPlayer.loadVideoById(song.youtube_id);
    listenPlayer.pauseVideo(); // Wait for sync ping to play
    setListenStatus('Loaded next song. Waiting for host playback.');
  }

  if (changed) refreshQueue();
  else renderQueue();
}

// ── Realtime ──────────────────────────────────────────────────
function setupRealtime() {
  // Use module-level syncChannel (fixes the scope bug causing "Failed to add song")
  syncChannel = supabase.channel(`room-${roomCode}`);

  syncChannel
    .on('postgres_changes', { event: '*', schema: 'public', table: 'queue', filter: `room_id=eq.${roomData.id}` }, () => {
      refreshQueue();
    })
    .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'rooms', filter: `id=eq.${roomData.id}` }, (payload) => {
      if (payload.new.status === 'ended' || payload.new.status === 'paused') {
        if (payload.new.status === 'ended') {
          showStatusModal(ICONS.door, 'Room ended', 'The host has closed this session. Thanks for listening!');
        } else {
          roomIsPaused = true;
          roomData.status = 'paused';
          showPausedBanner(true);
        }
      } else if (payload.new.status === 'active') {
        roomIsPaused = false;
        roomData.status = 'active';
        showPausedBanner(false);
        if (roomData.mode === 'listen_together') setListenStatus('Connected. Waiting for host audio.');
        refreshQueue();
      }
    })
    .on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'rooms', filter: `id=eq.${roomData.id}` }, (payload) => {
      if (payload.old?.id && payload.old.id !== roomData.id) return; // another room
      showStatusModal(ICONS.door, 'Room closed', 'The host has closed this session. Thanks for listening!');
    })
    .on('broadcast', { event: 'kick' }, ({ payload }) => {
      if (payload?.participant_id === participantId) checkIfKicked();
    })
    .on('broadcast', { event: 'reload_sync' }, ({ payload }) => {
      if (payload && payload.ids) {
        handleReloadLocalCleanups(payload.type, payload.ids);
        refreshQueue();
      }
    })
    .on('broadcast', { event: 'queue_update' }, () => {
      refreshQueue();
    })
    .on('broadcast', { event: 'now_playing' }, ({ payload }) => {
      // Instant now-playing update via broadcast (much faster than presence alone)
      if (payload?.currentSong !== undefined) {
        updateNowPlaying(payload.currentSong, payload.updatedAt || Date.now());
      }
    })
    .on('broadcast', { event: 'room_status_update' }, async () => {
      // Anyone in the room can send a message, so ask the database what is true
      const status = (await getRoom(roomCode).catch(() => null))?.status;
      if (status === 'paused' && !roomIsPaused) {
        roomIsPaused = true;
        roomData.status = 'paused';
        showPausedBanner(true);
        if (isListeningActive && isListenPlayerReady) listenPlayer.pauseVideo();
        showToast('Host has paused the session.', 'info');
      } else if (status === 'active' && roomIsPaused) {
        roomIsPaused = false;
        roomData.status = 'active';
        showPausedBanner(false);
        if (roomData.mode === 'listen_together') setListenStatus('Connected. Waiting for host audio.');
        refreshQueue();
      }
    })
    .on('broadcast', { event: 'sync_playback' }, ({ payload }) => {
      if (payload.songId !== currentSong?.id) return;
      if (payload.buffering) return; // a short hiccup on the host shouldn't stop the guests

      // Cache the last received sync message and timestamp
      lastPlaybackPayload = payload;
      lastPlaybackPayloadReceivedTime = Date.now();
      if (!isListeningActive || !isListenPlayerReady || !listenPlayer) return;

      if (payload.isPlaying) {
        // High precision sync: adjust by latency estimate and client offset
        const expectedTime = payload.currentTime + 0.05 + playbackOffset;
        const myTime = listenPlayer.getCurrentTime() || 0;
        
        if (listenPlayer.getPlayerState() !== YT.PlayerState.PLAYING) {
           listenPlayer.playVideo();
           setListenStatus('Playing in sync with host.');
        }

        autoResync(expectedTime, myTime);
      } else {
        if (listenPlayer.getPlayerState() === YT.PlayerState.PLAYING) {
          listenPlayer.pauseVideo();
          setListenStatus('Host paused playback.');
        }
      }
    })
    .on('broadcast', { event: 'skip_update' }, () => {
      updateSkipProgress();
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'skip_votes', filter: `room_id=eq.${roomData.id}` }, () => {
      updateSkipProgress();
    })
    .on('presence', { event: 'sync' }, () => {
      const state = syncChannel.presenceState();
      presenceCount = Object.keys(state).length;
      updateSkipProgress();
      
      const presences = Object.values(state).flat();
      const hosts = presences.filter(p => p.isHost);
      
      if (hosts.length > 0) {
        // Sort descending by updatedAt so we don't pick up a stale ghost connection
        hosts.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        const host = hosts[0];
        if (host.currentSong !== undefined) {
          updateNowPlaying(host.currentSong, host.updatedAt);
        }
      } else {
        refreshQueue();
      }
    })
    .subscribe(async (status) => {
      if (status === 'SUBSCRIBED') {
        reconnectBanner.classList.remove('visible');
        await syncChannel.track({ pid: participantId, name: displayName, isHost: false, isGuest });
        checkIfKicked(); // in case it happened while disconnected
        
        // Retry presence sync — presence state may not be immediately available
        // Attempt at 500ms, 1.5s, 3s to handle slow host presence hydration
        const trySyncPresence = (attempt = 0) => {
          syncWithPresence();
          if (attempt < 3 && !currentSong) {
            setTimeout(() => trySyncPresence(attempt + 1), attempt === 0 ? 1000 : 1500);
          }
        };
        setTimeout(() => trySyncPresence(), 500);
      } else if (status === 'CHANNEL_ERROR' || status === 'CLOSED') {
        reconnectBanner.classList.add('visible');
      }
    });
}

async function checkIfKicked() {
  if (!await isParticipantBanned(roomData.id, participantToken)) return;
  showStatusModal(ICONS.block, 'Removed', 'You have been removed from this room.');
  setTimeout(() => { window.location.replace('join.html'); }, 3000);
}

// ── Search ────────────────────────────────────────────────────
searchInput.addEventListener('input', () => {
  const q = searchInput.value.trim();
  if (q) {
    searchClear.classList.remove('hidden');
    clearTimeout(searchTimeout);
    searchTimeout = setTimeout(() => performSearch(q), 400);
  } else {
    searchClear.classList.add('hidden');
    resultsSection.classList.add('hidden');
    resultsList.innerHTML = '';
  }
});

searchClear.addEventListener('click', () => {
  searchInput.value = '';
  searchClear.classList.add('hidden');
  resultsSection.classList.add('hidden');
  resultsList.innerHTML = '';
  searchInput.focus();
});

searchInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    clearTimeout(searchTimeout);
    performSearch(searchInput.value.trim());
  }
});

async function performSearch(q) {
  if (!q || q.length < 2) return;
  if (roomIsPaused) { showToast('Session is paused — search is disabled.', 'info'); return; }
  searchSpinner.classList.remove('hidden');
  resultsSection.classList.remove('hidden');
  resultsList.innerHTML = searchSkeleton(4);

  try {
    const results = await searchYouTube(q);
    if (!results.length) {
      resultsList.innerHTML = '<p class="results-note">No results found</p>';
      return;
    }
    resultsList.innerHTML = results.map(r => `
      <button type="button" class="result-card"
              data-ytid="${escapeHtml(r.youtube_id)}"
              data-title="${escapeHtml(r.title)}"
              data-thumb="${escapeHtml(r.thumbnail_url)}">
        ${thumbImg(r, 'result-thumb')}
        <span class="result-info">
          <span class="result-title">${escapeHtml(r.title)}</span>
          <span class="result-author">${escapeHtml(r.author)}</span>
        </span>
        <span class="result-add-icon">${ICONS.plus}</span>
      </button>
    `).join('');

    resultsList.querySelectorAll('.result-card').forEach(card => {
      card.addEventListener('click', () => addSong(card));
    });

  } catch (err) {
    resultsList.innerHTML = '<p class="results-note">Search is down right now. Try again in a moment.</p>';
  } finally {
    searchSpinner.classList.add('hidden');
  }
}

async function addSong(card) {
  if (roomIsPaused) { showToast('Session is paused by host. Hang tight.', 'info'); return; }
  if (card.classList.contains('adding')) return;
  card.classList.add('adding');
  card.querySelector('.result-add-icon').innerHTML = '<span class="spinner"></span>';

  try {
    // Adds the song with this person's upvote already on it
    await asMember(async () => {
      const { error } = await supabase.rpc('add_song', {
        p_room_id: roomData.id,
        p_token: participantToken,
        p_youtube_id: card.dataset.ytid,
        p_title: card.dataset.title,
        p_thumbnail_url: card.dataset.thumb,
      });
      if (error) throw error;
    });
    await refreshQueue();

    // Broadcast update to all other participants
    if (syncChannel) syncChannel.send({ type: 'broadcast', event: 'queue_update', payload: {} });

    card.querySelector('.result-add-icon').innerHTML = ICONS.check;
    setTimeout(() => {
      searchInput.value = '';
      searchClear.classList.add('hidden');
      resultsSection.classList.add('hidden');
      resultsList.innerHTML = '';
    }, 600);
  } catch (err) {
    showToast(err.message === 'This room is paused.' ? 'This room is paused. Songs cannot be added.' : (err.message || 'Failed to add song'), 'error');
    card.classList.remove('adding');
    card.querySelector('.result-add-icon').innerHTML = ICONS.plus;
  }
}

// ── Skip button ───────────────────────────────────────────────
if (skipBtn) skipBtn.addEventListener('click', handleSkipVote);

// ── Utils ─────────────────────────────────────────────────────
function showStatusModal(icon, title, desc) {
  document.getElementById('status-icon').innerHTML = icon; // always one of ICONS
  document.getElementById('status-title').textContent = title;
  document.getElementById('status-desc').textContent = desc;
  statusModal.classList.remove('hidden');
}

// Start
init();
