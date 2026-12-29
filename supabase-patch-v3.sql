-- ============================================================
--  VOTIFY V2: Patch v3 (security and PIN fixes)
--
--  Run after supabase-schema-v2.sql, supabase-patch-v1.sql and
--  supabase-patch-v2.sql, in Supabase Dashboard > SQL Editor.
--  Safe to run more than once. Deletes no rooms, songs or accounts.
--
--  The website code from before this patch can't add songs or join rooms
--  once it is applied, so deploy the matching code straight after.
--
--  What it does
--    1. PIN rooms can be created (the old length check rejected the hash).
--    2. Host email addresses are no longer publicly readable.
--    3. Joining goes through join_room(), which checks the PIN and bans.
--    4. Adding songs, voting and skipping need a joined, unbanned guest.
--    5. Guest tokens, which act as passwords, are no longer readable.
--    6. Only the host can reload history or remove participants.
-- ============================================================

BEGIN;

-- ── 0. Throttle for wrong passwords and PINs (no client access) ──
CREATE TABLE IF NOT EXISTS public.attempt_throttle (
  key          TEXT PRIMARY KEY,
  fails        INTEGER     NOT NULL DEFAULT 0,
  window_start TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.attempt_throttle ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.attempt_throttle FROM anon, authenticated;

CREATE OR REPLACE FUNCTION throttle_blocked(p_key TEXT, p_max INTEGER)
RETURNS BOOLEAN AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.attempt_throttle
    WHERE key = p_key AND fails >= p_max
      AND window_start > now() - INTERVAL '5 minutes'
  );
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;

CREATE OR REPLACE FUNCTION throttle_fail(p_key TEXT)
RETURNS VOID AS $$
  INSERT INTO public.attempt_throttle AS t (key, fails) VALUES (p_key, 1)
  ON CONFLICT (key) DO UPDATE SET
    fails = CASE WHEN t.window_start > now() - INTERVAL '5 minutes' THEN t.fails + 1 ELSE 1 END,
    window_start = CASE WHEN t.window_start > now() - INTERVAL '5 minutes' THEN t.window_start ELSE now() END;
$$ LANGUAGE sql SECURITY DEFINER SET search_path = public;

REVOKE ALL ON FUNCTION throttle_blocked(TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION throttle_fail(TEXT) FROM PUBLIC, anon, authenticated;


-- ── 1. Room PINs ─────────────────────────────────────────────
-- The old check allowed 4 to 8 characters, but a bcrypt hash has 60.
ALTER TABLE public.rooms DROP CONSTRAINT IF EXISTS rooms_pin_check;

-- The host can look their PIN up again. Nobody else can read this table.
CREATE TABLE IF NOT EXISTS public.room_pins (
  room_id UUID PRIMARY KEY REFERENCES public.rooms(id) ON DELETE CASCADE,
  pin     TEXT NOT NULL
);
ALTER TABLE public.room_pins ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.room_pins FROM anon, authenticated;
GRANT SELECT ON public.room_pins TO authenticated;
DROP POLICY IF EXISTS "room_pins: host read" ON public.room_pins;
CREATE POLICY "room_pins: host read" ON public.room_pins FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.rooms r WHERE r.id = room_id AND r.host_id = auth.uid()));

INSERT INTO public.room_pins (room_id, pin)
SELECT id, pin FROM public.rooms WHERE pin IS NOT NULL AND pin NOT LIKE '$2%'
ON CONFLICT (room_id) DO NOTHING;

UPDATE public.rooms SET pin = hashed.h
FROM (SELECT id AS rid, crypt(pin, gen_salt('bf', 8)) AS h
      FROM public.rooms WHERE pin IS NOT NULL AND pin NOT LIKE '$2%') AS hashed
WHERE rooms.id = hashed.rid;

ALTER TABLE public.rooms
  ADD CONSTRAINT rooms_pin_check CHECK (pin IS NULL OR pin LIKE '$2%');

-- Which browser is hosting now, so a takeover can be checked in the database.
ALTER TABLE public.rooms ADD COLUMN IF NOT EXISTS host_instance UUID;

CREATE OR REPLACE FUNCTION create_room(p_code TEXT, p_name TEXT, p_mode TEXT, p_pin TEXT)
RETURNS TABLE (id UUID, code TEXT, name TEXT, mode TEXT, has_pin BOOLEAN) AS $$
DECLARE
  v_pin  TEXT := NULLIF(trim(COALESCE(p_pin, '')), '');
  v_room public.rooms%ROWTYPE;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;
  IF v_pin IS NOT NULL AND length(v_pin) NOT BETWEEN 4 AND 8 THEN
    RAISE EXCEPTION 'PIN must be 4 to 8 characters.';
  END IF;

  INSERT INTO public.rooms (code, name, host_id, mode, pin, status)
  VALUES (p_code, trim(p_name), auth.uid(), p_mode,
          CASE WHEN v_pin IS NULL THEN NULL ELSE crypt(v_pin, gen_salt('bf', 8)) END,
          'active')
  RETURNING * INTO v_room;

  IF v_pin IS NOT NULL THEN
    INSERT INTO public.room_pins (room_id, pin) VALUES (v_room.id, v_pin);
  END IF;

  RETURN QUERY SELECT v_room.id, v_room.code, v_room.name, v_room.mode, v_room.pin IS NOT NULL;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions;

-- Codes are unique across all rooms, so check all of them, not only active ones.
CREATE OR REPLACE FUNCTION generate_room_code()
RETURNS TEXT AS $$
DECLARE
  chars  TEXT := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  v_code TEXT;
BEGIN
  LOOP
    v_code := '';
    FOR i IN 1..6 LOOP
      v_code := v_code || substr(chars, floor(random() * length(chars) + 1)::int, 1);
    END LOOP;
    EXIT WHEN NOT EXISTS (SELECT 1 FROM public.rooms r WHERE r.code = v_code);
  END LOOP;
  RETURN v_code;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- True when the PIN is right or none is set. An empty PIN only asks
-- "is a PIN needed?", so it never counts as a wrong guess.
CREATE OR REPLACE FUNCTION verify_room_pin(p_code TEXT, p_pin TEXT)
RETURNS BOOLEAN AS $$
DECLARE
  v_room public.rooms%ROWTYPE;
  v_key  TEXT;
BEGIN
  SELECT * INTO v_room FROM public.rooms r
  WHERE r.code = upper(p_code) AND r.status IN ('active', 'paused');
  IF NOT FOUND THEN RETURN false; END IF;
  IF v_room.pin IS NULL THEN RETURN true; END IF;
  IF COALESCE(p_pin, '') = '' THEN RETURN false; END IF;

  v_key := 'pin:' || v_room.id;
  IF throttle_blocked(v_key, 30) THEN
    RAISE EXCEPTION 'Too many wrong PINs. Try again in a few minutes.';
  END IF;
  IF v_room.pin = crypt(p_pin, v_room.pin) THEN RETURN true; END IF;
  PERFORM throttle_fail(v_key);
  RETURN false;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions;


-- ── 2. Host accounts ─────────────────────────────────────────
-- Everyone may read usernames, nobody may read the email column. Hosts
-- can't mark themselves premium either.
REVOKE SELECT, INSERT, UPDATE ON public.profiles FROM anon, authenticated;
GRANT SELECT (id, username, avatar_url, created_at) ON public.profiles TO anon, authenticated;

-- Saves the signed-in host's username. The email comes from the account itself.
CREATE OR REPLACE FUNCTION save_profile(p_username TEXT)
RETURNS TEXT AS $$
DECLARE
  v_name TEXT := lower(trim(p_username));
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
  IF v_name !~ '^[a-z0-9_]{6,30}$' OR v_name LIKE 'user\_%' THEN
    RAISE EXCEPTION 'Username must be 6 to 30 letters, numbers or underscores, and can''t start with user_.';
  END IF;
  INSERT INTO public.profiles AS p (id, username, email)
  SELECT u.id, v_name, COALESCE(u.email, '') FROM auth.users u WHERE u.id = auth.uid()
  ON CONFLICT (id) DO UPDATE SET username = EXCLUDED.username, email = EXCLUDED.email;
  RETURN v_name;
EXCEPTION WHEN unique_violation THEN
  RAISE EXCEPTION 'That username is already taken.';
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- Username sign-in needs the account's email. It is returned only when the
-- password is right, and wrong guesses are limited per username.
CREATE OR REPLACE FUNCTION email_for_login(p_username TEXT, p_password TEXT)
RETURNS TABLE (status TEXT, email TEXT) AS $$
DECLARE
  v_name TEXT := lower(trim(p_username));
  v_mail TEXT;
  v_hash TEXT;
BEGIN
  IF throttle_blocked('login:' || v_name, 10) THEN
    RETURN QUERY SELECT 'locked'::text, NULL::text; RETURN;
  END IF;

  SELECT u.email::text, u.encrypted_password::text INTO v_mail, v_hash
  FROM public.profiles p JOIN auth.users u ON u.id = p.id
  WHERE p.username = v_name;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'no_account'::text, NULL::text;
  ELSIF COALESCE(v_hash, '') = '' THEN
    RETURN QUERY SELECT 'no_password'::text, NULL::text;
  ELSIF v_hash = crypt(p_password, v_hash) THEN
    RETURN QUERY SELECT 'ok'::text, v_mail;
  ELSE
    PERFORM throttle_fail('login:' || v_name);
    RETURN QUERY SELECT 'wrong_password'::text, NULL::text;
  END IF;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions;


-- ── 3. Hide the PIN hash and guest tokens ────────────────────
REVOKE SELECT ON public.rooms FROM anon, authenticated;
GRANT SELECT (id, code, name, host_id, status, mode, is_saved, saved_at,
              created_at, last_active_at, host_instance)
  ON public.rooms TO anon, authenticated;

REVOKE SELECT ON public.skip_votes FROM anon, authenticated;
GRANT SELECT (id, room_id, queue_item_id, created_at) ON public.skip_votes TO anon, authenticated;

DROP POLICY IF EXISTS "votes readable"       ON public.votes_cast;
DROP POLICY IF EXISTS "anyone can insert vote" ON public.votes_cast;
DROP POLICY IF EXISTS "anyone can update vote" ON public.votes_cast;
DROP POLICY IF EXISTS "anyone can delete vote" ON public.votes_cast;

DROP POLICY IF EXISTS "participants readable"             ON public.room_participants;
DROP POLICY IF EXISTS "anyone can upsert participant"     ON public.room_participants;
DROP POLICY IF EXISTS "anyone can update participant row" ON public.room_participants;
DROP POLICY IF EXISTS "participant can remove self"       ON public.room_participants;
DROP POLICY IF EXISTS "host can read participants"        ON public.room_participants;
CREATE POLICY "host can read participants" ON public.room_participants FOR SELECT
  USING (EXISTS (SELECT 1 FROM public.rooms r WHERE r.id = room_participants.room_id AND r.host_id = auth.uid()));

DROP POLICY IF EXISTS "bans readable"      ON public.room_bans;
DROP POLICY IF EXISTS "host can read bans" ON public.room_bans;
CREATE POLICY "host can read bans" ON public.room_bans FOR SELECT
  USING (EXISTS (SELECT 1 FROM public.rooms r WHERE r.id = room_bans.room_id AND r.host_id = auth.uid()));


-- ── 4. Joining a room ────────────────────────────────────────
-- A signed-in guest's token is their account id, which is public, so only
-- that account may use it.
CREATE OR REPLACE FUNCTION token_allowed(p_token TEXT)
RETURNS BOOLEAN AS $$
  SELECT length(COALESCE(p_token, '')) BETWEEN 16 AND 100
     AND (COALESCE(auth.uid()::text = p_token, false)
          OR NOT EXISTS (SELECT 1 FROM auth.users u WHERE u.id::text = p_token));
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;

CREATE OR REPLACE FUNCTION join_room(p_code TEXT, p_token TEXT, p_name TEXT, p_is_guest BOOLEAN, p_pin TEXT DEFAULT NULL)
RETURNS TABLE (status TEXT, participant_id UUID) AS $$
DECLARE
  v_room public.rooms%ROWTYPE;
  v_id   UUID;
BEGIN
  SELECT * INTO v_room FROM public.rooms r
  WHERE r.code = upper(trim(p_code)) AND r.status IN ('active', 'paused');
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'not_found'::text, NULL::uuid; RETURN;
  END IF;
  IF NOT token_allowed(p_token) THEN
    RAISE EXCEPTION 'Invalid participant.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.room_bans b WHERE b.room_id = v_room.id AND b.participant_token = p_token) THEN
    RETURN QUERY SELECT 'banned'::text, NULL::uuid; RETURN;
  END IF;

  -- Someone already in the room (a refresh, for example) isn't asked again.
  IF v_room.pin IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.room_participants m WHERE m.room_id = v_room.id AND m.participant_token = p_token)
     AND NOT verify_room_pin(v_room.code, p_pin) THEN
    RETURN QUERY SELECT 'pin_required'::text, NULL::uuid; RETURN;
  END IF;

  INSERT INTO public.room_participants AS m (room_id, participant_token, display_name, is_guest, last_seen_at)
  VALUES (v_room.id, p_token, left(COALESCE(NULLIF(trim(p_name), ''), 'Guest'), 60), COALESCE(p_is_guest, true), now())
  ON CONFLICT ON CONSTRAINT room_participants_room_id_participant_token_key
  DO UPDATE SET display_name = EXCLUDED.display_name, is_guest = EXCLUDED.is_guest, last_seen_at = now()
  RETURNING m.id INTO v_id;

  RETURN QUERY SELECT 'ok'::text, v_id;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions;

CREATE OR REPLACE FUNCTION is_member(p_room_id UUID, p_token TEXT)
RETURNS BOOLEAN AS $$
  SELECT token_allowed(p_token)
     AND EXISTS (SELECT 1 FROM public.room_participants m WHERE m.room_id = p_room_id AND m.participant_token = p_token)
     AND NOT EXISTS (SELECT 1 FROM public.room_bans b WHERE b.room_id = p_room_id AND b.participant_token = p_token);
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;

-- Raises a readable error unless this guest may act in this room right now.
CREATE OR REPLACE FUNCTION require_active_member(p_room_id UUID, p_token TEXT)
RETURNS VOID AS $$
BEGIN
  IF NOT is_member(p_room_id, p_token) THEN
    RAISE EXCEPTION 'You are not in this room. Join it again to take part.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.rooms r WHERE r.id = p_room_id AND r.status = 'active') THEN
    RAISE EXCEPTION 'This room is paused.';
  END IF;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

DROP FUNCTION IF EXISTS leave_room(UUID, TEXT);
CREATE FUNCTION leave_room(p_room_id UUID, p_token TEXT)
RETURNS VOID AS $$
BEGIN
  IF token_allowed(p_token) THEN
    DELETE FROM public.room_participants m WHERE m.room_id = p_room_id AND m.participant_token = p_token;
  END IF;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- Lets a guest's page check a "you were kicked" message before believing it.
CREATE OR REPLACE FUNCTION am_i_banned(p_room_id UUID, p_token TEXT)
RETURNS BOOLEAN AS $$
  SELECT EXISTS (SELECT 1 FROM public.room_bans b WHERE b.room_id = p_room_id AND b.participant_token = p_token);
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;


-- ── 5. Songs ─────────────────────────────────────────────────
-- New songs must have a real YouTube id. Existing rows are left alone.
DROP POLICY IF EXISTS "anyone can add to active room queue" ON public.queue;
DROP POLICY IF EXISTS "host can add to own queue"           ON public.queue;
CREATE POLICY "host can add to own queue" ON public.queue FOR INSERT
  WITH CHECK (
    youtube_id ~ '^[A-Za-z0-9_-]{11}$'
    AND EXISTS (SELECT 1 FROM public.rooms r WHERE r.id = queue.room_id AND r.host_id = auth.uid())
  );

-- Adds a song with the adder's own upvote, as one step.
CREATE OR REPLACE FUNCTION add_song(p_room_id UUID, p_token TEXT, p_youtube_id TEXT, p_title TEXT, p_thumbnail_url TEXT)
RETURNS UUID AS $$
DECLARE
  v_id UUID;
BEGIN
  PERFORM require_active_member(p_room_id, p_token);
  IF p_youtube_id IS NULL OR p_youtube_id !~ '^[A-Za-z0-9_-]{11}$' THEN
    RAISE EXCEPTION 'That video can''t be added.';
  END IF;
  INSERT INTO public.queue (room_id, youtube_id, title, thumbnail_url, added_by, upvotes, downvotes)
  SELECT p_room_id, p_youtube_id, left(COALESCE(NULLIF(trim(p_title), ''), 'Untitled'), 300),
         CASE WHEN p_thumbnail_url ~ '^https://' AND length(p_thumbnail_url) <= 1000 THEN p_thumbnail_url END,
         m.display_name, 1, 0
  FROM public.room_participants m WHERE m.room_id = p_room_id AND m.participant_token = p_token
  RETURNING queue.id INTO v_id;
  INSERT INTO public.votes_cast (queue_id, participant_token, vote_type) VALUES (v_id, p_token, 'up');
  RETURN v_id;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;


-- ── 6. Votes and skips ───────────────────────────────────────
-- One helper sets a guest's vote to up, down or none. Locking the song first
-- keeps the totals right when taps arrive together.
CREATE OR REPLACE FUNCTION set_vote(p_queue_id UUID, p_token TEXT, p_vote TEXT)
RETURNS VOID AS $$
DECLARE
  v_room UUID;
  v_old  TEXT;
BEGIN
  SELECT q.room_id INTO v_room FROM public.queue q WHERE q.id = p_queue_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'That song is no longer in the queue.'; END IF;
  PERFORM require_active_member(v_room, p_token);

  SELECT v.vote_type INTO v_old FROM public.votes_cast v
  WHERE v.queue_id = p_queue_id AND v.participant_token = p_token;
  IF v_old IS NOT DISTINCT FROM p_vote THEN RETURN; END IF;

  DELETE FROM public.votes_cast v WHERE v.queue_id = p_queue_id AND v.participant_token = p_token;
  IF p_vote IS NOT NULL THEN
    INSERT INTO public.votes_cast (queue_id, participant_token, vote_type) VALUES (p_queue_id, p_token, p_vote);
  END IF;
  UPDATE public.queue q SET
    upvotes   = q.upvotes   + (COALESCE(p_vote, '') = 'up')::int   - (COALESCE(v_old, '') = 'up')::int,
    downvotes = q.downvotes + (COALESCE(p_vote, '') = 'down')::int - (COALESCE(v_old, '') = 'down')::int
  WHERE q.id = p_queue_id;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION set_vote(UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION cast_upvote(p_queue_id UUID, p_token TEXT) RETURNS VOID AS $$
BEGIN PERFORM set_vote(p_queue_id, p_token, 'up'); END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

CREATE OR REPLACE FUNCTION cast_downvote(p_queue_id UUID, p_token TEXT) RETURNS VOID AS $$
BEGIN PERFORM set_vote(p_queue_id, p_token, 'down'); END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

CREATE OR REPLACE FUNCTION remove_vote(p_queue_id UUID, p_token TEXT) RETURNS VOID AS $$
BEGIN PERFORM set_vote(p_queue_id, p_token, NULL); END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- A guest's own votes and skips, so tokens stay hidden from everyone else.
CREATE OR REPLACE FUNCTION my_votes(p_token TEXT, p_queue_ids UUID[])
RETURNS TABLE (queue_id UUID, vote_type TEXT, skipped BOOLEAN) AS $$
  SELECT q.id,
         (SELECT v.vote_type FROM public.votes_cast v WHERE v.queue_id = q.id AND v.participant_token = p_token),
         EXISTS (SELECT 1 FROM public.skip_votes s WHERE s.queue_item_id = q.id AND s.participant_token = p_token)
  FROM public.queue q
  WHERE q.id = ANY(p_queue_ids) AND token_allowed(p_token);
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;

DROP POLICY IF EXISTS "anyone can insert skip vote"     ON public.skip_votes;
DROP POLICY IF EXISTS "anyone can delete own skip vote" ON public.skip_votes;
DROP POLICY IF EXISTS "host can delete skip votes"      ON public.skip_votes;
CREATE POLICY "host can delete skip votes" ON public.skip_votes FOR DELETE
  USING (EXISTS (SELECT 1 FROM public.rooms r WHERE r.id = skip_votes.room_id AND r.host_id = auth.uid()));

CREATE OR REPLACE FUNCTION submit_skip_vote(p_room_id UUID, p_queue_id UUID, p_token TEXT)
RETURNS VOID AS $$
BEGIN
  PERFORM require_active_member(p_room_id, p_token);
  IF NOT EXISTS (SELECT 1 FROM public.queue q WHERE q.id = p_queue_id AND q.room_id = p_room_id) THEN
    RAISE EXCEPTION 'That song is no longer in the queue.';
  END IF;
  INSERT INTO public.skip_votes (room_id, queue_item_id, participant_token)
  VALUES (p_room_id, p_queue_id, p_token);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;


-- ── 7. Host-only history reload ──────────────────────────────
CREATE OR REPLACE FUNCTION reload_history_tracks(p_room_id UUID, p_track_ids UUID[], p_reset_votes BOOLEAN)
RETURNS VOID AS $$
DECLARE
  v_ids UUID[];
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.rooms r WHERE r.id = p_room_id AND r.host_id = auth.uid()) THEN
    RAISE EXCEPTION 'Only the host can reload the history.';
  END IF;
  SELECT array_agg(q.id) INTO v_ids FROM public.queue q
  WHERE q.room_id = p_room_id AND q.id = ANY(p_track_ids);

  DELETE FROM public.skip_votes s WHERE s.queue_item_id = ANY(v_ids);
  IF p_reset_votes THEN
    DELETE FROM public.votes_cast v WHERE v.queue_id = ANY(v_ids);
    UPDATE public.queue q SET played = false, upvotes = 1, downvotes = 0 WHERE q.id = ANY(v_ids);
  ELSE
    UPDATE public.queue q SET played = false WHERE q.id = ANY(v_ids);
  END IF;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

COMMIT;

-- Make the API notice the new functions straight away.
NOTIFY pgrst, 'reload schema';
