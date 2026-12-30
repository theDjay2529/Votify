/* ============================================================
   Votify — Listen Together sync
   Keeps a guest's player in time with the host without gaps.

   Seeking makes YouTube rebuffer, which is an audible gap. So small
   differences are closed by playing slightly faster or slower, and a seek
   is only used when starting, when the host jumps, or when far behind.
   ============================================================ */

const ENDED = 0, PLAYING = 1, BUFFERING = 3;

const START = 0.15;         // seconds out of step before correcting
const FAR = 2.5;            // beyond this, changing speed takes too long: seek
const JUMP = 0.75;          // host position moved by this much: the host skipped
const SEEK_GAP = 15;        // seconds between automatic seeks
const HOST_BUFFER_WAIT = 2.5;

const median = (list) => {
  const s = [...list].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const push = (list, value, max) => { list.push(value); if (list.length > max) list.shift(); };

export function createListenSync({ getPlayer, getOffset, onStatus = () => {}, now = () => performance.now() / 1000 }) {
  let clocks = [];          // host clock minus ours, one per message
  let anchors = [];         // song position minus host clock
  let drifts = [];
  let lead = 0.3;           // how long this device takes to play after a seek, learned
  let learnLead = false;
  let playingSince = null;
  let lastSeek = -Infinity;
  let lastStart = -Infinity;
  let hostBufferingSince = null;
  let hostPlaying = false;
  let nudge = null;
  let speedMode = 'fine';   // fine (5%), then coarse (25%), then none, if the player refuses

  // The least delayed message gives the best view of the host's clock
  const expected = () => median(anchors) + Math.max(...clocks) + now() + 0.05 + getOffset();
  const drift = () => expected() - (getPlayer().getCurrentTime() || 0);

  function endNudge() {
    if (!nudge) return;
    clearTimeout(nudge.timer);
    clearTimeout(nudge.check);
    nudge = null;
    drifts = [];
    getPlayer()?.setPlaybackRate?.(1);
  }

  function startNudge(d) {
    const size = Math.abs(d);
    const step = speedMode === 'coarse' ? 0.25 : size > 0.8 ? 0.1 : 0.05;
    const seconds = Math.min(size / step, 15);
    const player = getPlayer();
    player.setPlaybackRate(1 + Math.sign(d) * step);
    nudge = {
      until: now() + seconds,
      timer: setTimeout(endNudge, seconds * 1000),
      // Some players only accept certain speeds, and stay at 1 otherwise
      check: setTimeout(() => {
        if (player.getPlaybackRate?.() !== 1) return;
        speedMode = speedMode === 'fine' ? 'coarse' : 'none';
        endNudge();
      }, Math.min(1000, seconds * 800))
    };
  }

  function seek() {
    endNudge();
    getPlayer().seekTo(Math.max(0, expected() + lead), true);
    lastSeek = now();
    playingSince = null;
    learnLead = true;
    drifts = [];
  }

  function start() {
    if (Math.abs(drift()) > 0.3) seek();
    lastStart = now();
    getPlayer().playVideo();
    onStatus('Playing in sync with host.');
  }

  function pause() {
    hostPlaying = false;
    anchors = [];
    drifts = [];
    playingSince = null;
    lastStart = -Infinity;
    endNudge();
    const state = getPlayer().getPlayerState();
    if (state === PLAYING || state === BUFFERING) {
      getPlayer().pauseVideo();
      onStatus('Host paused playback.');
    }
  }

  /** Handle one position message from the host (about one a second). */
  function onHost({ isPlaying, buffering, currentTime, timestamp }) {
    const t = now();
    const hostClock = timestamp / 1000;
    push(clocks, hostClock - t, 30);

    if (!isPlaying) {
      // A short hiccup on the host's side shouldn't stop everyone else
      if (buffering && hostPlaying) {
        hostBufferingSince ??= t;
        if (t - hostBufferingSince < HOST_BUFFER_WAIT) return;
      }
      pause();
      return;
    }
    hostBufferingSince = null;
    hostPlaying = true;

    const anchor = currentTime - hostClock;
    const jumped = anchors.length > 0 && Math.abs(anchor - median(anchors)) > JUMP;
    if (jumped) { anchors = []; drifts = []; endNudge(); }
    push(anchors, anchor, 5);

    const player = getPlayer();
    const state = player.getPlayerState();

    if (state === ENDED) {
      // We finished a moment before the host: wait for the next song
      if (expected() < (player.getDuration?.() || Infinity) - 3) start();
      return;
    }
    if (state === BUFFERING) { playingSince = null; endNudge(); return; }
    if (state !== PLAYING) {
      playingSince = null;
      if (t - lastStart > 4) start();
      return;
    }

    if (jumped && Math.abs(drift()) > FAR) { seek(); return; }
    playingSince ??= t;
    if (t - playingSince < 1) return; // still settling

    if (nudge) {
      if (t >= nudge.until) endNudge();
      return;
    }

    push(drifts, drift(), 3);
    if (drifts.length < 3) return;
    const d = median(drifts);

    if (learnLead) {
      learnLead = false;
      if (Math.abs(d) < FAR) lead = Math.min(3, Math.max(0, lead + d * 0.7));
    }
    if (Math.abs(d) > FAR || (speedMode === 'none' && Math.abs(d) > 1)) {
      if (t - lastSeek > SEEK_GAP) seek();
    } else if (speedMode !== 'none' && Math.abs(d) > (speedMode === 'coarse' ? 0.3 : START)) {
      startNudge(d);
    }
  }

  return {
    onHost,
    /** New song, or listening stopped or started. */
    reset() {
      endNudge();
      anchors = [];
      drifts = [];
      playingSince = null;
      lastStart = lastSeek = -Infinity;
      hostBufferingSince = null;
      hostPlaying = false;
      learnLead = false;
    },
    /** The Resync button. Returns false when there is nothing to sync to. */
    resync() {
      if (!clocks.length) return false;
      if (!hostPlaying || !anchors.length) return true;
      if (Math.abs(drift()) > 0.08) seek();
      if (getPlayer().getPlayerState() !== PLAYING) getPlayer().playVideo();
      onStatus('Playing in sync with host.');
      return true;
    }
  };
}
