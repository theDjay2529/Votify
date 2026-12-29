import { supabase } from './supabase-config.js';

// ============================================================
//  VOTIFY V2 — Rooms Module
//  Handles: room creation, validation, lifecycle, PIN verification
// ============================================================

// ── Create a New Room ────────────────────────────────────────
export async function createRoom({ name, mode, pin }) {
  const { data: { user }, error: authErr } = await supabase.auth.getUser();
  if (authErr || !user) throw new Error('Not authenticated.');

  // Hosts can keep multiple paused rooms, but only one room may be active.
  const existing = await getActiveRoom(user.id);
  if (existing) {
    const err = new Error('You already have an active room. Leave it first before creating a new one.');
    err.code = 'ROOM_EXISTS';
    err.room = existing;
    throw err;
  }

  // Generate unique room code via RPC
  const { data: code, error: codeErr } = await supabase.rpc('generate_room_code');
  if (codeErr) throw codeErr;

  // Use the create_room RPC so the PIN is hashed server-side (bcrypt via pgcrypto).
  // The raw PIN never touches the DB directly.
  const { data, error } = await supabase.rpc('create_room', {
    p_code: code,
    p_name: name.trim(),
    p_mode: mode,
    p_pin:  pin ? String(pin).trim() : null,
  });

  if (error) throw error;
  // RPC returns an array of rows; take the first.
  const row = Array.isArray(data) ? data[0] : data;
  if (!row) throw new Error('Room creation failed — no data returned.');
  return row; // { id, code, name, mode, has_pin }
}

// ── Get Active Room for a Host ───────────────────────────────
export async function getActiveRoom(hostId) {
  const { data, error } = await supabase
    .from('rooms')
    .select('id, code, name, mode')
    .eq('host_id', hostId)
    .eq('status', 'active')
    .maybeSingle();

  if (error) throw error;
  return data;
}

// ── Get Full Room Data (authenticated host only) ─────────────
// Returns active OR paused rooms so host can rejoin paused sessions.
// ⚠️  The `pin` column is intentionally excluded — it now contains a
//     bcrypt hash and should never be sent to the client. Use `has_pin`
//     (a computed boolean) to know whether a PIN exists.
export async function getRoomForHost(code) {
  const { data, error } = await supabase
    .from('rooms')
    .select('id, code, name, host_id, mode, status, is_saved, saved_at, created_at, last_active_at')
    .eq('code', code.toUpperCase())
    .in('status', ['active', 'paused'])
    .single();

  if (error) return null;

  // Determine has_pin separately via the verify RPC (empty string returns false
  // if a PIN is set, true if no PIN is required).
  if (data) {
    const { data: noPinNeeded } = await supabase.rpc('verify_room_pin', {
      p_code: data.code,
      p_pin: '',
    });
    data.has_pin = !noPinNeeded;
  }

  return data;
}

// ── Get Room by Code (public, participant-facing) ─────────────
// Returns active OR paused rooms so participants can see paused state.
export async function getRoom(code) {
  const { data, error } = await supabase
    .from('rooms')
    .select('id, code, name, mode, status')
    .eq('code', code.toUpperCase().trim())
    .in('status', ['active', 'paused'])
    .maybeSingle();

  if (error) throw error;
  return data;
}

// ── Check if a Room Requires a PIN (public) ──────────────────
export async function roomRequiresPin(code) {
  // We use the verify RPC with no PIN — it returns true if no PIN is set
  const { data, error } = await supabase.rpc('verify_room_pin', {
    p_code: code.toUpperCase(),
    p_pin: '',
  });
  if (error) return false;
  return !data; // If verify with empty pin returns false → room has a PIN
}

// ── Read the PIN (host only) ─────────────────────────────────
// The database only returns it to the host who made the room.
export async function getRoomPin(roomId) {
  const { data } = await supabase.from('room_pins').select('pin').eq('room_id', roomId).maybeSingle();
  return data?.pin ?? null;
}

// ── Verify Room PIN (participant-facing) ─────────────────────
// Calls a SECURITY DEFINER RPC — participant never reads pin column directly.
export async function verifyRoomPin(code, pin) {
  const { data, error } = await supabase.rpc('verify_room_pin', {
    p_code: code.toUpperCase(),
    p_pin: String(pin),
  });
  if (error) throw error;
  return data; // boolean
}

// ── Pause a Room (host leaves but room state is saved) ────────
export async function pauseRoom(roomId) {
  const { error } = await supabase
    .from('rooms')
    .update({ status: 'paused' })
    .eq('id', roomId);
  if (error) throw error;
}

// ── Reactivate a Paused Room ──────────────────────────────────
export async function activateRoom(roomId) {
  const { error } = await supabase
    .from('rooms')
    .update({ status: 'active' })
    .eq('id', roomId);
  if (error) throw error;
}

// ── End a Room ───────────────────────────────────────────────
// ── Delete a Room ────────────────────────────────────────────
export async function deleteRoom(roomId) {
  const { error } = await supabase
    .from('rooms')
    .delete()
    .eq('id', roomId);
  if (error) throw error;
}

// ── Get Paused Rooms for Host ─────────────────────────────────
export async function getPausedRooms(hostId) {
  const { data, error } = await supabase
    .from('rooms')
    .select('id, code, name, mode, status, created_at')
    .eq('host_id', hostId)
    .eq('status', 'paused')
    .order('created_at', { ascending: false });
  if (error) return [];
  return data || [];
}

// ── Get Recent Rooms for Host (last 5) ───────────────────────
export async function getRecentRooms(hostId) {
  const { data, error } = await supabase
    .from('rooms')
    .select('id, code, name, mode, status, created_at')
    .eq('host_id', hostId)
    .order('created_at', { ascending: false })
    .limit(5);

  if (error) throw error;
  return data || [];
}

// ── Kick a Participant (ban from room) ───────────────────────
export async function kickParticipant(roomId, participantToken, displayName) {
  // Look up display_name from room_participants if not passed directly
  let name = displayName;
  if (!name) {
    const { data } = await supabase
      .from('room_participants')
      .select('display_name')
      .eq('room_id', roomId)
      .eq('participant_token', participantToken)
      .maybeSingle();
    name = data?.display_name || null;
  }

  const { error } = await supabase
    .from('room_bans')
    .insert({ room_id: roomId, participant_token: participantToken, display_name: name });
  if (error) throw error;

  await supabase
    .from('room_participants')
    .delete()
    .eq('room_id', roomId)
    .eq('participant_token', participantToken);
}

// ── Join a Room (participant-facing) ──────────────────────────
// The database checks the PIN and bans, then records the participant.
// Returns { status, participant_id }, where status is one of
// 'ok', 'pin_required', 'banned' or 'not_found'.
export async function joinRoom(code, token, displayName, isGuest) {
  const { data, error } = await supabase.rpc('join_room', {
    p_code: code,
    p_token: token,
    p_name: displayName,
    p_is_guest: isGuest,
    p_pin: sessionStorage.getItem(`votify_pin_${code}`),
  });
  if (error) throw error;
  return data[0];
}

// ── Check if This Participant is Banned ───────────────────────
export async function isParticipantBanned(roomId, token) {
  const { data } = await supabase.rpc('am_i_banned', { p_room_id: roomId, p_token: token });
  return data === true;
}

// ── Remove Participant on Voluntary Leave ─────────────────────
export async function removeParticipant(roomId, participantToken) {
  const { error } = await supabase.rpc('leave_room', {
    p_room_id: roomId,
    p_token:   participantToken,
  });
  if (error) console.error('[Votify] Remove participant error:', error);
}

// ── Host Takeover ─────────────────────────────────────────────
// The room records which browser is hosting. Only the host account can change
// it, so a takeover message can be checked before it is believed.
export async function claimHosting(roomId, instanceId) {
  const { error } = await supabase.from('rooms').update({ host_instance: instanceId }).eq('id', roomId);
  if (error) throw error;
}

export async function getHostInstance(roomId) {
  const { data } = await supabase.from('rooms').select('host_instance').eq('id', roomId).maybeSingle();
  return data?.host_instance ?? null;
}

// ── Get Participant List for Host ────────────────────────────
export async function getRoomParticipants(roomId) {
  const { data, error } = await supabase
    .from('room_participants')
    .select('*')
    .eq('room_id', roomId)
    .order('joined_at', { ascending: true });

  if (error) throw error;
  return data || [];
}

// ── Get Banned Participants for Host ─────────────────────────
export async function getBannedParticipants(roomId) {
  const { data, error } = await supabase
    .from('room_bans')
    .select('id, room_id, participant_token, display_name, banned_at')
    .eq('room_id', roomId)
    .order('banned_at', { ascending: false });
  if (error) return [];
  return data || [];
}

// ── Unban a Participant ───────────────────────────────────────
export async function unbanParticipant(roomId, participantToken) {
  const { error } = await supabase
    .from('room_bans')
    .delete()
    .eq('room_id', roomId)
    .eq('participant_token', participantToken);
  if (error) throw error;
}
