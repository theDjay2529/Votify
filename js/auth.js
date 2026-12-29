import { supabase } from './supabase-config.js';

// ============================================================
//  VOTIFY V2 — Auth Module
//  Handles: Google OAuth, username+password login, guest tokens,
//           auth guards, and first-time profile setup.
// ============================================================

const AUTH_REDIRECT = new URL('auth.html', window.location.href).toString();

// ── Guest Token ──────────────────────────────────────────────
// Each anonymous participant gets a persistent UUID in localStorage.
// This is used as their identity for voting and presence — not a security boundary.
export function getOrCreateGuestToken() {
  let token = localStorage.getItem('votify_guest_token');
  if (!token) {
    token = crypto.randomUUID();
    localStorage.setItem('votify_guest_token', token);
  }
  return token;
}

// ── Session Helpers ──────────────────────────────────────────
export async function getSession() {
  const { data: { session } } = await supabase.auth.getSession();
  return session;
}

export async function getUser() {
  const session = await getSession();
  return session?.user ?? null;
}

// ── Auth Guards ──────────────────────────────────────────────
// Call at the top of any host-only page.
// Returns the session if authenticated, otherwise redirects to auth.html.
export async function requireAuth() {
  const session = await getSession();
  if (!session) {
    window.location.replace('auth.html');
    return null;
  }
  return session;
}

// ── Google OAuth Sign-In ─────────────────────────────────────
export async function signInWithGoogle() {
  const { error } = await supabase.auth.signInWithOAuth({
    provider: 'google',
    options: {
      redirectTo: AUTH_REDIRECT,
      queryParams: {
        access_type: 'offline',
        prompt: 'consent',
      },
    },
  });
  if (error) throw error;
}

// ── Username + Password Sign-In ──────────────────────────────
// Swaps the username and password for the account's email, then signs in with Supabase.
export async function signInWithUsername(username, password) {
  if (!username || !password) throw new Error('Username and password are required.');

  // The email is only returned when the password is right (see patch v3).
  const { data, error: lookupErr } = await supabase.rpc('email_for_login', {
    p_username: username,
    p_password: password,
  });
  if (lookupErr) throw new Error('Failed to look up account. Please try again.');
  const account = data?.[0];
  const problems = {
    no_account: 'No account found with that username.',
    no_password: 'This account does not have a password set. Please sign in with Google.',
    wrong_password: 'Incorrect password. Please try again.',
    locked: 'Too many failed attempts for this account. Please wait 5 minutes.',
  };
  if (account?.status !== 'ok') throw new Error(problems[account?.status] || 'Sign-in failed. Please try again.');

  const { error } = await supabase.auth.signInWithPassword({
    email: account.email,
    password,
  });

  if (error) {
    if (error.message.toLowerCase().includes('invalid login') || error.message.toLowerCase().includes('invalid credentials')) {
      throw new Error('Incorrect password. Please try again.');
    }
    if (error.message.toLowerCase().includes('email not confirmed')) {
      throw new Error('Please confirm your email address before signing in.');
    }
    throw error;
  }
}

// ── Sign Out ─────────────────────────────────────────────────
export async function signOut() {
  await supabase.auth.signOut();
  window.location.replace('index.html');
}

// ── Profile Helpers ──────────────────────────────────────────
// Uses maybeSingle() so it never throws — returns null if no row exists.
export async function getProfile(userId) {
  const { data, error } = await supabase
    .from('profiles')
    .select('id, username, avatar_url, created_at')
    .eq('id', userId)
    .maybeSingle();
  if (error) {
    console.error('[Votify] getProfile error:', error);
    return null;
  }
  return data;
}

// A profile is "complete" once the host has set a real username
// (the auto-generated stub starts with 'user_')
export function isProfileComplete(profile) {
  return profile && profile.username && !profile.username.startsWith('user_');
}

// ── First-Time Profile Setup ─────────────────────────────────
// Called after first Google OAuth sign-in to set username + optional password.
export async function setupProfile({ userId, username, password }) {
  const clean = username.toLowerCase().trim();

  if (clean.length < 6) throw new Error('Username must be at least 6 characters.');
  if (!/^[a-z0-9_]+$/.test(clean)) {
    throw new Error('Username may only contain lowercase letters, numbers, and underscores.');
  }

  // Uniqueness check (DB has a UNIQUE constraint but we catch it early for UX)
  const { data: taken } = await supabase
    .from('profiles')
    .select('id')
    .eq('username', clean)
    .maybeSingle();

  if (taken && taken.id !== userId) throw new Error('That username is already taken.');

  // Step 1: Set password FIRST (if provided).
  // We do this before saving the profile so that if the password call fails,
  // the user sees the error and can try again — not a silent failure.
  if (password) {
    if (password.length < 8) throw new Error('Password must be at least 8 characters.');
    const { error: pwErr } = await supabase.auth.updateUser({ password });
    if (pwErr) {
      // "same password" is non-fatal for re-runs, everything else is a real error.
      const msg = pwErr.message.toLowerCase();
      if (!msg.includes('different from') && !msg.includes('same password')) {
        throw new Error('Failed to set password: ' + pwErr.message);
      }
    }
  }

  // Step 2: Save the username. The database fills in the email itself.
  const { error: saveErr } = await supabase.rpc('save_profile', { p_username: clean });
  if (saveErr) throw saveErr;

  // Step 3: Verify the save actually worked.
  const { data: saved } = await supabase
    .from('profiles')
    .select('username')
    .eq('id', userId)
    .maybeSingle();

  if (!saved || saved.username !== clean) {
    throw new Error('Profile save failed — please try again.');
  }
}
