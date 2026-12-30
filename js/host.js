/* ============================================================
   VOTIFY: Host Screen Logic (V2)
   YouTube Player + Room Scoping + Presence Broadcasting
   ============================================================ */

import { supabase } from './supabase-config.js';
import { requireAuth, getProfile } from './auth.js';
import { getRoomForHost, pauseRoom, activateRoom, getRoomParticipants, kickParticipant, getBannedParticipants, unbanParticipant, claimHosting, getHostInstance, getRoomPin } from './rooms.js';
import { escapeHtml, thumbImg, netScore, sortQueue, showToast, searchSkeleton, searchYouTube, updateList, swapText, ICONS } from './ui.js';

// ── State ──
let player = null;
let currentSong = null;
let currentSongUpdatedAt = Date.now();
let isPlayerReady = false;
let queue = [];
let roomCode = null;
let roomData = null;
let syncChannel = null;
let presenceCount = 0;
let participantsRun = 0;
let isAdvancing = false; // a finished or skipped song is being replaced
let hostIdentity = null;
let syncInterval = null;
const hostInstanceId = crypto.randomUUID();
let hostTakeoverActive = false;
let presenceSyncPromise = null;
let resolvePresenceSync = null;

// ── DOM Elements ──
const nowPlayingSection  = document.getElementById('now-playing-section');
const nowPlayingTitle    = document.getElementById('now-playing-title');
const idleState          = document.getElementById('idle-state');
const queueList          = document.getElementById('queue-list');
const statQueue          = document.getElementById('stat-queue');
const statPlayed         = document.getElementById('stat-played');
const nowPlayingBy       = document.getElementById('now-playing-by');
const vinyl              = document.getElementById('vinyl');
const reconnectBanner    = document.getElementById('reconnect-banner');
const pBadge             = document.getElementById('p-badge');
const participantsList   = document.getElementById('participants-list');
const btnToggleQr        = document.getElementById('btn-toggle-qr');

// ── Initialization ───────────────────────────────────────────
async function init() {
  // 1. Auth Guard
  const session = await requireAuth();
  if (!session) return;
  hostIdentity = session.user.id;

  // 2. Room Context
  const params = new URLSearchParams(window.location.search);
  roomCode = params.get('room')?.toUpperCase();

  if (!roomCode) {
    window.location.replace('home.html');
    return;
  }

  roomData = await getRoomForHost(roomCode);
  if (!roomData || roomData.host_id !== hostIdentity) {
    showToast('Room not found or you are not the host.', 'error');
    setTimeout(() => window.location.replace('home.html'), 2000);
    return;
  }

  // 3. Update UI with Room Data
  setupRoomName(roomData.name);
  document.getElementById('display-room-code').textContent = roomData.code;
  fitRoomCode();
  document.fonts?.load('500 40px Newsreader').then(fitRoomCode, () => {});
  
  if (roomData.has_pin) {
    document.getElementById('btn-toggle-pin').classList.remove('hidden');
  }

  // 4. QR Code
  generateQRCode();

  // 5. YouTube Player
  initPlayer();

  // 6. Initial Data
  await refreshQueue();
  await refreshPlayedCount();

  // 7. If room was paused, reactivate it before publishing host presence.
  if (roomData.status === 'paused') {
    await activateRoom(roomData.id);
    roomData.status = 'active';
  }

  // 8. Host Search
  setupHostSearch();

  // 9. Realtime & Presence
  setupRealtime();
}

async function setupHostSearch() {
  const wrapper = document.getElementById('host-search-wrapper');
  const input = document.getElementById('host-search-input');
  const results = document.getElementById('host-search-results');
  const resultsList = document.getElementById('host-results-list');
  const spinner = document.getElementById('host-search-spinner');
  const clear = document.getElementById('host-search-clear');
  if (!wrapper || !input || !results) return;

  wrapper.classList.remove('hidden');

  let searchTimeout = null;
  input.addEventListener('input', () => {
    const q = input.value.trim();
    if (q) {
      clear?.classList.remove('hidden');
      clearTimeout(searchTimeout);
      searchTimeout = setTimeout(async () => {
        try {
          spinner?.classList.remove('hidden');
          results.classList.remove('hidden');
          resultsList.innerHTML = searchSkeleton(3);
          const songs = await searchYouTube(q, 5);
          renderHostSearchResults(songs);
        } catch (err) {
          console.error('Host search error:', err);
          resultsList.innerHTML = '<p class="results-note">Search is down right now. Try again in a moment.</p>';
        } finally {
          spinner?.classList.add('hidden');
        }
      }, 400);
    } else {
      clear?.classList.add('hidden');
      results.classList.add('hidden');
      resultsList.innerHTML = '';
    }
  });

  clear?.addEventListener('click', () => {
    input.value = '';
    clear.classList.add('hidden');
    results.classList.add('hidden');
    resultsList.innerHTML = '';
    input.focus();
  });
}

function renderHostSearchResults(songs) {
  const results = document.getElementById('host-search-results');
  const resultsList = document.getElementById('host-results-list');
  if (!songs.length) { 
    resultsList.innerHTML = '<p class="results-note">No results found</p>';
    return; 
  }
  results.classList.remove('hidden');
  resultsList.innerHTML = songs.map(r => `
    <button type="button" class="result-card host-search-item"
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

  resultsList.querySelectorAll('.host-search-item').forEach(item => {
    item.addEventListener('click', async () => {
      const { ytid, title, thumb } = item.dataset;
      try {
        const { data, error } = await supabase.from('queue').insert({
          room_id: roomData.id,
          youtube_id: ytid,
          title: title,
          thumbnail_url: thumb,
          added_by: 'Host',
          upvotes: 1, // Host auto-upvotes
        }).select();
        if (error) throw error;
        showToast('Added "' + title + '"', 'success');
        document.getElementById('host-search-input').value = '';
        document.getElementById('host-search-clear')?.classList.add('hidden');
        results.classList.add('hidden');
        refreshQueue();
        if (syncChannel) syncChannel.send({ type: 'broadcast', event: 'queue_update', payload: {} });
      } catch (err) {
        showToast('Failed to add song', 'error');
      }
    });
  });
}

// Shows the room name. One that is too long for the card moves past like a sign.
function setupRoomName(name) {
  const label = document.getElementById('display-room-name');
  const row = document.getElementById('join-room');
  const track = label.parentElement;
  label.textContent = name;
  row.title = name;

  const fit = () => {
    const width = label.getBoundingClientRect().width;
    const moving = width > row.clientWidth;
    if (moving === row.classList.contains('moving')) return;
    row.classList.toggle('moving', moving);
    track.querySelector('[aria-hidden]')?.remove();
    if (!moving) return;
    const copy = label.cloneNode(true); // follows behind, so the loop has no gap
    copy.removeAttribute('id');
    copy.setAttribute('aria-hidden', 'true');
    track.append(copy);
    track.style.animationDuration = `${Math.max(6, width / 45)}s`;
  };
  new ResizeObserver(fit).observe(row);
  new ResizeObserver(fit).observe(label); // the font can arrive late
}

// Codes with wide letters, such as W, shrink to fit the join card
function fitRoomCode() {
  const el = document.getElementById('display-room-code');
  el.style.setProperty('--fit', 1);
  const text = document.createRange();
  text.selectNodeContents(el);
  const room = el.clientWidth / text.getBoundingClientRect().width;
  if (room < 1) el.style.setProperty('--fit', (room * 0.98).toFixed(3));
}

// ── QR Code ──────────────────────────────────────────────────
function generateQRCode() {
  const qrContainer = document.getElementById('qr-code');
  const baseUrl     = (import.meta.env.VITE_DEPLOYED_URL || window.location.origin).replace(/\/+$/, '');
  const joinUrl     = `${baseUrl}/join.html?room=${roomCode}`;

  const copyBtn = document.getElementById('btn-copy-link');
  copyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(joinUrl);
      swapText(copyBtn, 'Copied');
      setTimeout(() => swapText(copyBtn, 'Copy link'), 1800);
    } catch {
      showToast(joinUrl, 'info'); // copying is blocked, so show it instead
    }
  });

  // ── QR Code: drawn here, with a web service as the backup ──
  const size = 360; // drawn large, then scaled down by the stylesheet
  qrContainer.innerHTML = '';
  if (typeof QRCode !== 'undefined') {
    new QRCode(qrContainer, {
      text: joinUrl,
      width: size,
      height: size,
      colorDark: '#21100d',
      colorLight: '#f0dfc6',
      correctLevel: QRCode.CorrectLevel.M,
    });
    return;
  }
  const img = document.createElement('img');
  img.alt = 'QR code to join this room';
  img.src = `https://api.qrserver.com/v1/create-qr-code/?size=${size}x${size}&data=${encodeURIComponent(joinUrl)}&bgcolor=f0dfc6&color=21100d&margin=0`;
  img.onerror = () => { qrContainer.innerHTML = '<p class="results-note">QR unavailable</p>'; };
  qrContainer.appendChild(img);
}

// ── YouTube IFrame Player ────────────────────────────────────
async function initPlayer() {
  await window.__ytReady;
  player = new YT.Player('yt-player', {
    height: '100%',
    width: '100%',
    playerVars: {
      autoplay: 1,
      controls: 1,
      modestbranding: 1,
      rel: 0,
      fs: 1,
      iv_load_policy: 3,
    },
    events: {
      onReady: onPlayerReady,
      onStateChange: onPlayerStateChange,
      onError: onPlayerError,
    },
  });
}

function onPlayerReady() {
  isPlayerReady = true;
  playNextSong();
}

function onPlayerStateChange(event) {
  if (event.data === YT.PlayerState.ENDED) {
    markCurrentAsPlayed();
  }
  // The record behind the glass turns only while music is playing
  vinyl.classList.toggle('spinning', event.data === YT.PlayerState.PLAYING);
  // Broadcast playback state on any play/pause/buffer change
  broadcastPlaybackState();
}

function onPlayerError(event) {
  console.error('[Votify] Player error:', event.data);
  showToast('Playback error — skipping...', 'error');
  markCurrentAsPlayed();
}

// ── Playback Logic ───────────────────────────────────────────
async function playNextSong() {
  if (!isPlayerReady) return;

  try {
    // Play the song at the top of the list everyone sees
    const { data, error } = await supabase
      .from('queue')
      .select('*')
      .eq('room_id', roomData.id)
      .eq('played', false);

    if (error) throw error;

    if (data && data.length > 0) {
      const song = sortQueue(data)[0];
      currentSong = song;
      currentSongUpdatedAt = Date.now();

      // UI
      nowPlayingSection.classList.add('active');
      idleState.classList.add('hidden');
      document.getElementById('now-playing-badge').classList.remove('hidden');
      swapText(nowPlayingTitle, song.title);
      swapText(nowPlayingBy, `Added by ${song.added_by || 'Unknown'}`);

      player.loadVideoById(song.youtube_id);
      await broadcastState();
      await refreshQueue();
    } else {
      currentSong = null;
      currentSongUpdatedAt = Date.now();
      nowPlayingSection.classList.remove('active');
      idleState.classList.remove('hidden');
      document.getElementById('now-playing-badge').classList.add('hidden');
      swapText(nowPlayingTitle, 'Nothing playing yet');
      swapText(nowPlayingBy, 'Songs start as soon as someone adds one');
      vinyl.classList.remove('spinning');
      if (player?.stopVideo) player.stopVideo();
      await broadcastState();
      await refreshQueue();
    }
  } catch (err) {
    showToast('Failed to load next song', 'error');
  }
}

async function markCurrentAsPlayed() {
  // Skip votes arrive twice (broadcast and database), so only act on the first
  if (!currentSong || isAdvancing) return;
  isAdvancing = true;
  try {
    const { error } = await supabase.from('queue').update({ played: true }).eq('id', currentSong.id);
    if (error) throw error;
    currentSong = null;
    await refreshPlayedCount();
    setTimeout(() => { isAdvancing = false; playNextSong(); }, 1000);
  } catch (err) {
    isAdvancing = false;
    showToast('Failed to update queue', 'error');
  }
}

// ── Queue Display ────────────────────────────────────────────
async function refreshQueue() {
  try {
    const { data, error } = await supabase
      .from('queue')
      .select('*')
      .eq('room_id', roomData.id)
      .eq('played', false);

    if (error) throw error;
    queue = sortQueue(data || []);
    renderQueueList();
  } catch (err) {
    console.error(err);
  }
}

function renderQueueList() {
  const upNext = currentSong ? queue.filter(s => s.id !== currentSong.id) : queue;
  if (statQueue) statQueue.textContent = upNext.length;

  if (upNext.length === 0) {
    queueList.innerHTML = `
      <div class="queue-empty">
        <p>No songs in the queue yet</p>
        <p class="queue-empty-hint">They appear here as people add them</p>
      </div>`;
    return;
  }

  updateList(queueList, upNext.map((song, i) => {
    const score = netScore(song);
    const scoreClass = score > 0 ? 'pos' : score < 0 ? 'neg' : 'neutral';
    return `
      <div class="queue-song" data-id="${song.id}">
        <span class="queue-song-rank">${i + 1}</span>
        ${thumbImg(song, 'queue-song-thumb')}
        <div class="queue-song-info">
          <div class="queue-song-title">${escapeHtml(song.title)}</div>
          <div class="queue-song-by">${escapeHtml(song.added_by || 'Unknown')}</div>
        </div>
        <div class="queue-song-score ${scoreClass}">${score}</div>
        <button class="btn-delete-track" data-id="${song.id}" title="Remove song" aria-label="Remove song">${ICONS.close}</button>
      </div>
    `;
  }).join(''));

  queueList.querySelectorAll('.btn-delete-track').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (await showConfirm('Remove Song', 'Remove this song from the queue?')) {
        const { error } = await supabase.from('queue').update({ played: true }).eq('id', btn.dataset.id);
        if (!error) {
          await refreshQueue();
          await refreshPlayedCount();
        } else {
          showToast('Failed to remove song', 'error');
        }
      }
    });
  });
}

async function refreshPlayedCount() {
  const { count } = await supabase
    .from('queue')
    .select('*', { count: 'exact', head: true })
    .eq('room_id', roomData.id)
    .eq('played', true);
  if (statPlayed) statPlayed.textContent = count || 0;
  // If history tab is active, refresh it too
  if (document.getElementById('history-list') && !document.getElementById('history-list').classList.contains('hidden')) {
    await refreshHistory();
  }
}

async function refreshHistory() {
  const historyList = document.getElementById('history-list');
  if (!historyList) return;
  const { data } = await supabase
    .from('queue')
    .select('*')
    .eq('room_id', roomData.id)
    .eq('played', true)
    .order('created_at', { ascending: false });
  const songs = data || [];
  if (!songs.length) {
    historyList.innerHTML = '<div class="queue-empty"><p>No songs played yet</p></div>';
    return;
  }
  updateList(historyList, songs.map((song, i) => `
    <div class="queue-song played" data-id="${song.id}">
      <span class="queue-song-rank">${i + 1}</span>
      ${thumbImg(song, 'queue-song-thumb')}
      <div class="queue-song-info">
        <div class="queue-song-title">${escapeHtml(song.title)}</div>
        <div class="queue-song-by">Added by ${escapeHtml(song.added_by || 'Unknown')}</div>
      </div>
    </div>
  `).join(''));
}

// ── Realtime & Presence ──────────────────────────────────────
function setupRealtime() {
  syncChannel = supabase.channel(`room-${roomCode}`);
  presenceSyncPromise = new Promise((resolve) => {
    resolvePresenceSync = resolve;
  });

  syncChannel
    .on('postgres_changes', { 
      event: '*', 
      schema: 'public', 
      table: 'queue', 
      filter: `room_id=eq.${roomData.id}` 
    }, (payload) => {
      refreshQueue();
      if (!currentSong && payload.eventType === 'INSERT') playNextSong();
    })
    .on('postgres_changes', {
      event: '*',
      schema: 'public',
      table: 'room_participants',
      filter: `room_id=eq.${roomData.id}`
    }, () => {
      refreshParticipants();
    })
    .on('broadcast', { event: 'participant_left' }, () => {
      refreshParticipants();
    })
    .on('broadcast', { event: 'host_takeover' }, async (payload) => {
      const incomingId = payload.payload?.instanceId;
      if (!incomingId || incomingId === hostInstanceId) return;
      // Anyone in the room can send a message, so check it with the database
      if (await getHostInstance(roomData.id) === incomingId) {
        await handleRemoteHostTakeover();
      }
    })
    .on('presence', { event: 'sync' }, () => {
      const state = syncChannel.presenceState();
      presenceCount = Object.keys(state).length;
      if (pBadge) pBadge.textContent = presenceCount;
      refreshParticipants();

      if (resolvePresenceSync) {
        resolvePresenceSync();
        resolvePresenceSync = null;
      }
    })
    .subscribe(async (status) => {
      if (status === 'SUBSCRIBED') {
        reconnectBanner.classList.remove('visible');
        await Promise.race([
          presenceSyncPromise,
          new Promise(resolve => setTimeout(resolve, 1000))
        ]);

        const cancelled = await checkForExistingHostSession();
        if (cancelled) return;
        if (hostTakeoverActive) return;
        await claimHosting(roomData.id, hostInstanceId).catch(err => console.warn('[Votify] Could not claim hosting:', err));
        await broadcastState();
        await broadcastRoomStatus(roomData.status);
      } else {
        reconnectBanner.classList.add('visible');
      }
    });

  // Skip votes arrive as a message and as a database change. Either one is enough.
  syncChannel.on('broadcast', { event: 'skip_update' }, checkSkipVotes);

  supabase
    .channel(`skips-${roomData.id}`)
    .on('postgres_changes', {
      event: 'INSERT',
      schema: 'public',
      table: 'skip_votes',
      filter: `room_id=eq.${roomData.id}`
    }, checkSkipVotes)
    .subscribe();

  // Sync loop for Listen Together mode (Silent Disco)
  if (roomData.mode === 'listen_together') {
    if (syncInterval) clearInterval(syncInterval);
    syncInterval = setInterval(() => {
      broadcastPlaybackState();
    }, 1000); // Sync every 1 second
  }
}

async function checkSkipVotes() {
  if (!currentSong) return;
  const songId = currentSong.id;
  const { count } = await supabase
    .from('skip_votes')
    .select('id', { count: 'exact', head: true })
    .eq('room_id', roomData.id)
    .eq('queue_item_id', songId);

  const threshold = Math.ceil(presenceCount / 2);
  if (count >= threshold && currentSong?.id === songId && !isAdvancing) {
    showToast('Enough votes to skip', 'info');
    markCurrentAsPlayed();
  }
}

async function broadcastState() {
  if (syncChannel) {
    syncChannel.send({
      type: 'broadcast',
      event: 'now_playing',
      payload: { currentSong, updatedAt: currentSongUpdatedAt }
    });
    await syncChannel.track({
      isHost: true,
      instanceId: hostInstanceId,
      currentSong,
      updatedAt: currentSongUpdatedAt,
      roomStatus: roomData.status
    });
  }
}

async function checkForExistingHostSession() {
  if (!syncChannel) return false;
  const state = syncChannel.presenceState();
  const activeHosts = Object.values(state)
    .flat()
    .filter(entry => entry.isHost === true && entry.instanceId !== hostInstanceId); // not this screen itself

  if (activeHosts.length === 0) return false;

  const takeOver = await showConfirm(
    'Active Host Session Detected',
    'A host session for this room is already active on another device. Take over hosting here and disconnect the old session?'
  );

  if (!takeOver) {
    window.location.replace('home.html');
    return true;
  }

  if (syncChannel) {
    await claimHosting(roomData.id, hostInstanceId); // before the message, so it can be checked
    syncChannel.send({
      type: 'broadcast',
      event: 'host_takeover',
      payload: { instanceId: hostInstanceId, timestamp: Date.now() }
    });
  }

  return false;
}

async function handleRemoteHostTakeover() {
  if (hostTakeoverActive) return;
  hostTakeoverActive = true;

  showToast('Your host session was taken over by a new device.', 'error');
  if (player && typeof player.pauseVideo === 'function') {
    player.pauseVideo();
  }

  const overlay = document.getElementById('pause-overlay');
  if (overlay) {
    overlay.querySelector('.pause-overlay-text').textContent = 'Host Session Taken Over';
    overlay.querySelector('.pause-overlay-sub').textContent = 'Another device has taken control of this room. This session will now end.';
    overlay.classList.add('visible');
  }

  try {
    if (syncChannel) {
      // The room carries on with the new host, so guests aren't told it paused
      if (syncInterval) clearInterval(syncInterval);
      await syncChannel.unsubscribe();
    }
  } catch (err) {
    console.warn('[Votify] Host takeover cleanup failed:', err);
  }

  setTimeout(() => {
    window.location.replace('home.html');
  }, 3000);
}

async function broadcastRoomStatus(status) {
  if (!syncChannel) return;
  await syncChannel.send({
    type: 'broadcast',
    event: 'room_status_update',
    payload: { status }
  });
}

function broadcastPlaybackState() {
  if (!syncChannel || !player || !currentSong || roomData?.mode !== 'listen_together') return;
  
  // Only broadcast if the player is fully ready
  if (typeof player.getPlayerState !== 'function') return;

  const state = player.getPlayerState();
  const isPlaying = state === YT.PlayerState.PLAYING;
  const currentTime = player.getCurrentTime() || 0;
  
  syncChannel.send({
    type: 'broadcast',
    event: 'sync_playback',
    payload: {
      songId: currentSong.id,
      youtubeId: currentSong.youtube_id,
      isPlaying,
      buffering: state === YT.PlayerState.BUFFERING,
      currentTime,
      timestamp: Date.now()
    }
  });
}

// ── Participants ─────────────────────────────────────────────
async function refreshParticipants() {
  const run = ++participantsRun;
  let list = await getRoomParticipants(roomData.id);
  const banned = await getBannedParticipants(roomData.id);

  if (syncChannel) {
    const presenceState = syncChannel.presenceState();
    const activePresence = Object.values(presenceState)
      .flat()
      .filter((entry) => !entry.isHost && entry.pid)
      .map((entry) => ({
        // Guests only announce a public id. Their row, which the host can read, has the rest.
        participant_token: list.find((row) => row.id === entry.pid)?.participant_token || '',
        id: entry.pid,
        display_name: entry.name || 'Guest',
        is_guest: entry.isGuest !== undefined ? entry.isGuest : true,
      }));

    if (activePresence.length > 0) {
      list = activePresence;
    }
  }

  // Prepend Host manually
  const { data: { session } } = await supabase.auth.getSession();
  const profile = await getProfile(session?.user?.id);
  const hostName = profile?.username || session?.user?.email?.split('@')[0] || 'Host';

  // Active participants tab
  const activeTabContent = `
    <div class="p-row">
      <div class="p-row-info">
        <span class="p-row-name">${escapeHtml(hostName)} <span class="p-row-host">Host</span></span>
        <span class="p-row-meta">Signed in</span>
      </div>
    </div>
  ` + list.map(p => `
    <div class="p-row">
      <div class="p-row-info">
        <span class="p-row-name">${escapeHtml(p.display_name || 'Guest')}</span>
        <span class="p-row-meta">${p.is_guest ? 'Guest' : 'Signed in'}</span>
      </div>
      <button class="btn-kick" data-token="${escapeHtml(p.participant_token)}" data-id="${escapeHtml(p.id)}" data-name="${escapeHtml(p.display_name || 'Guest')}">Kick</button>
    </div>
  `).join('');

  // Banned participants tab
  const bannedTabContent = banned.length === 0
    ? '<p class="results-note">No one is banned</p>'
    : banned.map(b => `
      <div class="p-row">
        <div class="p-row-info">
          <span class="p-row-name">${escapeHtml(b.display_name || 'Unknown participant')}</span>
          <span class="p-row-meta">Banned ${new Date(b.banned_at).toLocaleDateString()}</span>
        </div>
        <button class="btn-unban" data-token="${escapeHtml(b.participant_token)}">Unban</button>
      </div>
    `).join('');

  if (run !== participantsRun) return; // a newer refresh is already on its way

  // Keep the open tab open when the list refreshes under it
  const onBannedTab = document.getElementById('dtab-banned')?.classList.contains('active');

  participantsList.innerHTML = `
    <div class="drawer-tabs">
      <button class="drawer-tab active" id="dtab-active">Active (${list.length + 1})</button>
      <button class="drawer-tab" id="dtab-banned">Banned (${banned.length})</button>
    </div>
    <div id="dpanel-active" class="drawer-panel">${activeTabContent}</div>
    <div id="dpanel-banned" class="drawer-panel hidden">${bannedTabContent}</div>
  `;

  // Drawer tab switching
  document.getElementById('dtab-active')?.addEventListener('click', () => {
    document.getElementById('dtab-active').classList.add('active');
    document.getElementById('dtab-banned').classList.remove('active');
    document.getElementById('dpanel-active').classList.remove('hidden');
    document.getElementById('dpanel-banned').classList.add('hidden');
  });
  document.getElementById('dtab-banned')?.addEventListener('click', () => {
    document.getElementById('dtab-banned').classList.add('active');
    document.getElementById('dtab-active').classList.remove('active');
    document.getElementById('dpanel-banned').classList.remove('hidden');
    document.getElementById('dpanel-active').classList.add('hidden');
  });

  if (onBannedTab) document.getElementById('dtab-banned').click();

  participantsList.querySelectorAll('.btn-kick').forEach(btn => {
    btn.addEventListener('click', async () => {
      const nameToKick = btn.dataset.name;
      if (await showConfirm('Kick participant', `Kick "${nameToKick}" from the room?`)) {
        if (!btn.dataset.token) { showToast('That person has already left.', 'info'); return refreshParticipants(); }
        await kickParticipant(roomData.id, btn.dataset.token, btn.dataset.name);
        if (syncChannel) {
          syncChannel.send({ type: 'broadcast', event: 'kick', payload: { participant_id: btn.dataset.id } });
        }
        showToast('Participant kicked.', 'info');
        refreshParticipants();
      }
    });
  });

  participantsList.querySelectorAll('.btn-unban').forEach(btn => {
    btn.addEventListener('click', async () => {
      await unbanParticipant(roomData.id, btn.dataset.token);
      showToast('Participant unbanned.', 'success');
      refreshParticipants();
    });
  });
}

// ── UI Events ────────────────────────────────────────────────
document.getElementById('btn-skip-track').addEventListener('click', () => {
  if (currentSong) markCurrentAsPlayed();
});

document.getElementById('btn-clear-queue').addEventListener('click', async () => {
  const isQueueActive = document.getElementById('tab-queue')?.classList.contains('active');

  if (isQueueActive) {
    if (await showConfirm('Clear Queue', 'Clear all upcoming songs?')) {
      let query = supabase.from('queue').delete().eq('room_id', roomData.id).eq('played', false);
      if (currentSong) {
        query = query.neq('id', currentSong.id);
      }
      const { error } = await query;
      if (error) {
        showToast('Failed to clear queue', 'error');
      } else {
        showToast('Queue cleared', 'info');
        await refreshQueue();
        await refreshPlayedCount();
      }
    }
  } else {
    if (await showConfirm('Clear History', 'Clear all played songs from history?')) {
      const { error } = await supabase.from('queue').delete().eq('room_id', roomData.id).eq('played', true);
      if (error) {
        showToast('Failed to clear history', 'error');
      } else {
        showToast('History cleared', 'info');
        await refreshPlayedCount();
        await refreshHistory();
      }
    }
  }
});

// Queue / History tab switching
document.getElementById('tab-queue')?.addEventListener('click', () => {
  document.getElementById('tab-queue').classList.add('active');
  document.getElementById('tab-history').classList.remove('active');
  document.getElementById('queue-list').classList.remove('hidden');
  document.getElementById('history-list').classList.add('hidden');
  
  const clearBtn = document.getElementById('btn-clear-queue');
  if (clearBtn) {
    clearBtn.title = 'Clear Queue';
    clearBtn.setAttribute('aria-label', 'Clear Queue');
  }
  document.getElementById('btn-reload-queue')?.classList.add('hidden');
});

document.getElementById('tab-history')?.addEventListener('click', async () => {
  document.getElementById('tab-history').classList.add('active');
  document.getElementById('tab-queue').classList.remove('active');
  document.getElementById('queue-list').classList.add('hidden');
  document.getElementById('history-list').classList.remove('hidden');
  
  const clearBtn = document.getElementById('btn-clear-queue');
  if (clearBtn) {
    clearBtn.title = 'Clear History';
    clearBtn.setAttribute('aria-label', 'Clear History');
  }
  document.getElementById('btn-reload-queue')?.classList.remove('hidden');
  await refreshHistory();
});

document.getElementById('btn-reload-queue')?.addEventListener('click', async () => {
  try {
    const { data: historySongs, error: countError } = await supabase
      .from('queue')
      .select('id')
      .eq('room_id', roomData.id)
      .eq('played', true);

    if (countError) throw countError;

    if (!historySongs || historySongs.length === 0) {
      showToast('No history to reload', 'info');
      return;
    }

    const selection = await showReloadOptions();
    if (!selection) return;

    const historyIds = historySongs.map(s => s.id);

    // Call the database RPC to clear skip_votes, votes_cast, and update queue state atomically
    const { error } = await supabase.rpc('reload_history_tracks', {
      p_room_id: roomData.id,
      p_track_ids: historyIds,
      p_reset_votes: (selection === 'reset')
    });

    if (error) throw error;

    if (selection === 'reset') {
      showToast('Songs are back in the queue with fresh votes', 'success');
    } else {
      showToast('Songs are back in the queue with their votes', 'success');
    }

    // Broadcast reload event to participants so they clear their local caches
    if (syncChannel) {
      syncChannel.send({
        type: 'broadcast',
        event: 'reload_sync',
        payload: { type: selection, ids: historyIds }
      });
    }

    await refreshPlayedCount();
    await refreshQueue();
    await refreshHistory();

    if (!currentSong) {
      await playNextSong();
    }
  } catch (err) {
    console.error(err);
    showToast('Failed to reload history', 'error');
  }
});


document.getElementById('btn-toggle-pin').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  const label = document.getElementById('display-room-pin');
  if (btn.getAttribute('aria-pressed') === 'true') {
    btn.setAttribute('aria-pressed', 'false');
    swapText(label, 'Show PIN');
    return;
  }
  btn.disabled = true;
  const pin = await getRoomPin(roomData.id);
  btn.disabled = false;
  if (!pin) { showToast('This PIN could not be loaded.', 'error'); return; }
  btn.setAttribute('aria-pressed', 'true');
  swapText(label, pin);
});

let isBlurred = false;
document.getElementById('btn-blur-player')?.addEventListener('click', () => {
  isBlurred = !isBlurred;
  document.getElementById('player-blur-overlay').classList.toggle('active', isBlurred);
  document.getElementById('btn-blur-player').setAttribute('aria-pressed', String(isBlurred));
  // No toast — silent toggle
});

document.getElementById('btn-end-session').addEventListener('click', async () => {
  if (await showConfirm('Leave Session', 'Save and pause the room? Participants will see a hold message until you rejoin.')) {
    try {
      if (syncInterval) clearInterval(syncInterval);
      await pauseRoom(roomData.id);
      roomData.status = 'paused';
      // Toggle V2 Pause Overlay
      document.getElementById('pause-overlay')?.classList.add('visible');
      // Broadcast after the DB write so participants and persisted state agree.
      if (syncChannel) {
        await syncChannel.send({ type: 'broadcast', event: 'room_status_update', payload: { status: 'paused' } });
        await new Promise(r => setTimeout(r, 300)); // let broadcast propagate
      }
    } catch (err) {
      console.error('[Votify] pauseRoom failed:', err);
      showToast('Failed to pause the room. Please try again.', 'error');
      return;
    }
    window.location.replace('home.html');
  }
});

document.getElementById('btn-show-participants')?.addEventListener('click', () => {
  document.getElementById('participants-drawer').classList.remove('hidden');
  refreshParticipants();
});

document.getElementById('btn-close-drawer')?.addEventListener('click', () => {
  document.getElementById('participants-drawer').classList.add('hidden');
});

btnToggleQr?.addEventListener('click', () => {
  const qrSection = document.getElementById('qr-section');
  if (!qrSection) return;
  const collapsed = qrSection.classList.toggle('collapsed');
  btnToggleQr.textContent = collapsed ? 'Show QR code' : 'Hide QR code';
  btnToggleQr.setAttribute('aria-expanded', String(!collapsed));
});

// Click outside drawer to close
document.getElementById('participants-drawer')?.addEventListener('click', (e) => {
  if (e.target === e.currentTarget) {
    e.currentTarget.classList.add('hidden');
  }
});

// ── Confirm Modal ────────────────────────────────────────────
function showConfirm(title, msg) {
  return new Promise(resolve => {
    const modal = document.getElementById('confirm-modal');
    document.getElementById('modal-title').textContent = title;
    document.getElementById('modal-message').textContent = msg;
    modal.classList.add('visible');
    const cleanup = (res) => {
      modal.classList.remove('visible');
      document.getElementById('modal-confirm').onclick = null;
      document.getElementById('modal-cancel').onclick = null;
      resolve(res);
    };
    document.getElementById('modal-confirm').onclick = () => cleanup(true);
    document.getElementById('modal-cancel').onclick = () => cleanup(false);
  });
}

function showReloadOptions() {
  return new Promise(resolve => {
    const modal = document.getElementById('reload-modal');
    if (!modal) {
      resolve(null);
      return;
    }
    modal.classList.add('visible');
    
    const cleanup = (val) => {
      modal.classList.remove('visible');
      document.getElementById('btn-reload-reset').onclick = null;
      document.getElementById('btn-reload-keep').onclick = null;
      document.getElementById('btn-reload-cancel').onclick = null;
      resolve(val);
    };

    document.getElementById('btn-reload-reset').onclick = () => cleanup('reset');
    document.getElementById('btn-reload-keep').onclick = () => cleanup('keep');
    document.getElementById('btn-reload-cancel').onclick = () => cleanup(null);
  });
}

// Start
init();
