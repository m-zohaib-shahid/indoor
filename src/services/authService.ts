import { AuthError, type User } from '@supabase/supabase-js';
import { hasSupabaseAnonKey, supabase, supabaseAnonKey, supabaseUrl } from '../lib/supabase';

export type OAuthProvider = 'google' | 'github';

export interface AuthUser {
  id: string;
  name: string;
  role: string;
  email: string;
  avatarUrl?: string;
  provider: 'email' | 'google' | 'github';
  emailVerified: boolean;
  createdAt: string;
}

export interface SignUpInput {
  fullName: string;
  email: string;
  password: string;
}

export type SignUpResult =
  | { status: 'authenticated'; user: AuthUser }
  | { status: 'verification-required'; email: string; method: 'code' | 'link' };

export interface SignInInput {
  email: string;
  password: string;
  rememberMe?: boolean;
}

export interface VerifyEmailInput {
  email: string;
  code: string;
}

export interface ConfirmPasswordResetInput {
  email: string;
  code: string;
  newPassword: string;
}

export interface PublicAuthConfig {
  oAuthProviders: OAuthProvider[];
  requireEmailVerification: boolean;
  verifyEmailMethod: 'code' | 'link';
  resetPasswordMethod: 'code' | 'link';
  passwordMinLength: number;
  requireNumber: boolean;
  requireLowercase: boolean;
  requireUppercase: boolean;
  requireSpecialChar: boolean;
  disableSignup: boolean;
}

export type AuthErrorCode =
  | 'wrong-credentials'
  | 'email-already-exists'
  | 'email-not-verified'
  | 'invalid-code'
  | 'rate-limited'
  | 'oauth-iframe-blocked'
  | 'config-error'
  | 'network-error'
  | 'validation-error';

export class AuthServiceError extends Error {
  code: AuthErrorCode;

  constructor(code: AuthErrorCode, message: string) {
    super(message);
    this.name = 'AuthServiceError';
    this.code = code;
  }
}

const EPHEMERAL_SESSION_KEY = 'indoor_nav_ephemeral_session_v1';
const TAB_ALIVE_KEY = 'indoor_nav_tab_alive_v1';

const normalizeEmail = (email: string): string => email.trim().toLowerCase();

function ensureOnline(): void {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new AuthServiceError(
      'network-error',
      'You appear to be offline. Please check your internet connection and try again.'
    );
  }
}

function getSupabaseClient() {
  if (!supabase || !hasSupabaseAnonKey) {
    throw new AuthServiceError(
      'config-error',
      'Supabase is missing VITE_SUPABASE_ANON_KEY in your environment variables. Add your project anon key to .env.local (or deployment settings) and restart the app.'
    );
  }
  return supabase;
}

function setSessionPersistencePreference(rememberMe: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    if (rememberMe) {
      window.localStorage.removeItem(EPHEMERAL_SESSION_KEY);
      window.sessionStorage.setItem(TAB_ALIVE_KEY, '1');
    } else {
      window.localStorage.setItem(EPHEMERAL_SESSION_KEY, '1');
      window.sessionStorage.setItem(TAB_ALIVE_KEY, '1');
    }
  } catch {
    // Ignore storage restriction errors
  }
}

function clearSessionPersistencePreference(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(EPHEMERAL_SESSION_KEY);
    window.sessionStorage.removeItem(TAB_ALIVE_KEY);
  } catch {
    // Ignore storage restriction errors
  }
}

function shouldInvalidateEphemeralSession(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const isEphemeral = window.localStorage.getItem(EPHEMERAL_SESSION_KEY) === '1';
    const isSameTab = window.sessionStorage.getItem(TAB_ALIVE_KEY) === '1';
    return isEphemeral && !isSameTab;
  } catch {
    return false;
  }
}

function toAuthUser(user: User): AuthUser {
  const email = user.email ?? '';
  const meta =
    user.user_metadata && typeof user.user_metadata === 'object'
      ? (user.user_metadata as Record<string, unknown>)
      : {};
  const appMeta =
    user.app_metadata && typeof user.app_metadata === 'object'
      ? (user.app_metadata as Record<string, unknown>)
      : {};

  const rawNameCandidates = [meta.full_name, meta.name, meta.user_name];
  const profileName = rawNameCandidates.find(
    (val): val is string => typeof val === 'string' && val.trim().length > 0
  );
  const fallbackName = email.split('@')[0] || 'Navigator';

  const roleMeta =
    typeof meta.role === 'string' && meta.role.trim() ? meta.role.trim() : 'Member';

  const rawAvatarCandidates = [meta.avatar_url, meta.picture, meta.avatarUrl];
  const avatarUrl = rawAvatarCandidates
    .find((val): val is string => typeof val === 'string' && /^https?:\/\//i.test(val.trim()))
    ?.trim();

  const rawProvider =
    typeof appMeta.provider === 'string' ? appMeta.provider.toLowerCase() : '';
  const providersList = Array.isArray(appMeta.providers)
    ? appMeta.providers.map((p) => String(p).toLowerCase())
    : [];

  let provider: AuthUser['provider'] = 'email';
  if (rawProvider === 'google' || providersList.includes('google')) {
    provider = 'google';
  } else if (rawProvider === 'github' || providersList.includes('github')) {
    provider = 'github';
  }

  return {
    id: user.id,
    name: profileName ? profileName.trim() : fallbackName,
    role: roleMeta,
    email,
    avatarUrl,
    provider,
    emailVerified: Boolean(user.email_confirmed_at),
    createdAt: user.created_at,
  };
}

function mapSupabaseError(err: unknown, fallbackMessage: string): AuthServiceError {
  if (err instanceof AuthServiceError) return err;

  if (err instanceof AuthError || (err && typeof err === 'object' && 'message' in err)) {
    const authErr = err as { message?: string; status?: number; code?: string };
    const msg = authErr.message || fallbackMessage;
    const lower = msg.toLowerCase();
    const errorCode = String(authErr.code || '').toLowerCase();
    const status = typeof authErr.status === 'number' ? authErr.status : undefined;

    if (
      status === 0 ||
      lower.includes('failed to fetch') ||
      lower.includes('network') ||
      lower.includes('timeout')
    ) {
      return new AuthServiceError(
        'network-error',
        'Unable to reach Supabase authentication. Please check your connection and try again.'
      );
    }

    if (status === 429 || errorCode.includes('rate_limit') || lower.includes('too many requests')) {
      return new AuthServiceError(
        'rate-limited',
        'Too many attempts. Please wait a minute before trying again.'
      );
    }

    if (
      errorCode === 'email_not_confirmed' ||
      lower.includes('email not confirmed') ||
      lower.includes('not verified')
    ) {
      return new AuthServiceError(
        'email-not-verified',
        'Your email address has not been verified yet. Enter the verification code sent to your inbox or confirm the email link.'
      );
    }

    if (
      errorCode === 'user_already_exists' ||
      errorCode === 'email_exists' ||
      lower.includes('already registered') ||
      lower.includes('already exists')
    ) {
      return new AuthServiceError(
        'email-already-exists',
        'An account with this email is already registered. Try signing in instead.'
      );
    }

    if (
      errorCode === 'otp_expired' ||
      errorCode === 'otp_disabled' ||
      lower.includes('token has expired') ||
      lower.includes('invalid otp') ||
      lower.includes('invalid token') ||
      lower.includes('invalid code')
    ) {
      return new AuthServiceError(
        'invalid-code',
        msg || 'Invalid or expired verification code. Please check the code or request a new one.'
      );
    }

    if (
      lower.includes('invalid api key') ||
      lower.includes('apikey') ||
      lower.includes('no api key')
    ) {
      return new AuthServiceError(
        'config-error',
        'Invalid or missing VITE_SUPABASE_ANON_KEY. Double-check your public anon key from Supabase Project Settings → API.'
      );
    }

    if (
      lower.includes('unsupported provider') ||
      lower.includes('provider is not enabled') ||
      errorCode === 'provider_disabled'
    ) {
      return new AuthServiceError(
        'config-error',
        'This social sign-in provider is currently disabled in Supabase. Open Supabase Dashboard → Authentication → Providers to enable it and add your OAuth Client ID & Secret.'
      );
    }

    if (
      errorCode === 'invalid_credentials' ||
      lower.includes('invalid login credentials') ||
      lower.includes('invalid email or password') ||
      status === 401
    ) {
      return new AuthServiceError(
        'wrong-credentials',
        'Incorrect email or password. If you have not created a password account yet, switch to Sign Up—or sign in with Google/GitHub if you used a social account.'
      );
    }

    return new AuthServiceError('validation-error', msg);
  }

  return new AuthServiceError('validation-error', fallbackMessage);
}

const DEFAULT_PUBLIC_CONFIG: PublicAuthConfig = {
  oAuthProviders: ['google', 'github'],
  requireEmailVerification: true,
  verifyEmailMethod: 'code',
  resetPasswordMethod: 'code',
  passwordMinLength: 6,
  requireNumber: false,
  requireLowercase: false,
  requireUppercase: false,
  requireSpecialChar: false,
  disableSignup: false,
};

async function fetchSupabaseAuthSettings(): Promise<{
  external?: Record<string, boolean>;
  disable_signup?: boolean;
  mailer_autoconfirm?: boolean;
} | null> {
  if (!supabaseUrl || !supabaseAnonKey) return null;
  try {
    const res = await fetch(`${supabaseUrl}/auth/v1/settings`, {
      headers: { apikey: supabaseAnonKey },
    });
    if (!res.ok) return null;
    return (await res.json()) as {
      external?: Record<string, boolean>;
      disable_signup?: boolean;
      mailer_autoconfirm?: boolean;
    };
  } catch {
    return null;
  }
}

export const authService = {
  async getAuthConfig(): Promise<PublicAuthConfig> {
    const settings = await fetchSupabaseAuthSettings();
    if (!settings) return DEFAULT_PUBLIC_CONFIG;
    return {
      ...DEFAULT_PUBLIC_CONFIG,
      requireEmailVerification: !settings.mailer_autoconfirm,
      disableSignup: Boolean(settings.disable_signup),
    };
  },

  async signUp({ fullName, email, password }: SignUpInput): Promise<SignUpResult> {
    ensureOnline();
    const client = getSupabaseClient();

    const cleanEmail = normalizeEmail(email);
    const cleanName = fullName.trim();

    const { data, error } = await client.auth.signUp({
      email: cleanEmail,
      password,
      options: {
        data: {
          full_name: cleanName,
          name: cleanName,
          role: 'Member',
        },
        ...(typeof window !== 'undefined' ? { emailRedirectTo: window.location.origin } : {}),
      },
    });

    if (error) {
      throw mapSupabaseError(error, 'Unable to create your account right now. Please try again.');
    }

    // Supabase returns an empty identities array when email already exists (with confirmation enabled)
    if (data.user && Array.isArray(data.user.identities) && data.user.identities.length === 0) {
      throw new AuthServiceError(
        'email-already-exists',
        'An account with this email is already registered. Try signing in instead.'
      );
    }

    if (data.session && data.user) {
      setSessionPersistencePreference(true);
      return {
        status: 'authenticated',
        user: toAuthUser(data.user),
      };
    }

    if (data.user) {
      return {
        status: 'verification-required',
        email: data.user.email ?? cleanEmail,
        method: 'code',
      };
    }

    throw new AuthServiceError(
      'validation-error',
      'Unexpected registration response. Please try signing in.'
    );
  },

  async verifyEmail({ email, code }: VerifyEmailInput): Promise<AuthUser> {
    ensureOnline();
    const client = getSupabaseClient();

    const cleanEmail = normalizeEmail(email);
    const cleanCode = code.trim();

    const { data, error } = await client.auth.verifyOtp({
      email: cleanEmail,
      token: cleanCode,
      type: 'signup',
    });

    if (error) {
      throw mapSupabaseError(
        error,
        'Invalid or expired verification code. Please double-check and try again.'
      );
    }

    if (!data.user) {
      throw new AuthServiceError(
        'invalid-code',
        'Verification could not be completed. Please try again.'
      );
    }

    setSessionPersistencePreference(true);
    return toAuthUser(data.user);
  },

  async resendVerificationCode(email: string): Promise<void> {
    ensureOnline();
    const client = getSupabaseClient();

    const cleanEmail = normalizeEmail(email);
    const { error } = await client.auth.resend({
      type: 'signup',
      email: cleanEmail,
      options:
        typeof window !== 'undefined' ? { emailRedirectTo: window.location.origin } : undefined,
    });

    if (error) {
      throw mapSupabaseError(
        error,
        'Unable to resend verification code right now. Please try again shortly.'
      );
    }
  },

  async signIn({ email, password, rememberMe = true }: SignInInput): Promise<AuthUser> {
    ensureOnline();
    const client = getSupabaseClient();

    const cleanEmail = normalizeEmail(email);
    const { data, error } = await client.auth.signInWithPassword({
      email: cleanEmail,
      password,
    });

    if (error) {
      throw mapSupabaseError(
        error,
        'Incorrect email or password. Please check your credentials and try again.'
      );
    }

    if (!data.user || !data.session) {
      throw new AuthServiceError(
        'wrong-credentials',
        'Unable to start a session. Please try again.'
      );
    }

    setSessionPersistencePreference(rememberMe);
    return toAuthUser(data.user);
  },

  async signInWithOAuth(provider: OAuthProvider): Promise<void> {
    ensureOnline();
    const client = getSupabaseClient();
    const providerLabel = provider === 'google' ? 'Google' : 'GitHub';

    if (typeof window !== 'undefined' && window.self !== window.top) {
      throw new AuthServiceError(
        'oauth-iframe-blocked',
        `Social sign-in with ${providerLabel} cannot open inside an embedded preview frame. Open this app in a full browser tab to continue with ${providerLabel}.`
      );
    }

    // Check live Supabase provider flag first so disabled providers show a clear in-app error
    // instead of redirecting to a raw Supabase JSON error page.
    const settings = await fetchSupabaseAuthSettings();
    if (settings?.external && settings.external[provider] === false) {
      throw new AuthServiceError(
        'config-error',
        `${providerLabel} sign-in is not enabled yet in your Supabase project. Open Supabase Dashboard → Authentication → Providers → ${providerLabel}, enable it, add your ${providerLabel} Client ID & Secret, and set Callback URL to ${supabaseUrl}/auth/v1/callback.`
      );
    }

    setSessionPersistencePreference(true);
    const redirectTo =
      typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3000';

    const { error } = await client.auth.signInWithOAuth({
      provider,
      options: {
        redirectTo,
        ...(provider === 'google'
          ? { queryParams: { prompt: 'select_account' } }
          : {}),
      },
    });

    if (error) {
      throw mapSupabaseError(
        error,
        `Unable to continue with ${providerLabel} right now.`
      );
    }
  },

  async requestPasswordReset(email: string): Promise<void> {
    ensureOnline();
    const client = getSupabaseClient();

    const cleanEmail = normalizeEmail(email);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      throw new AuthServiceError('validation-error', 'Please enter a valid email address.');
    }

    const { error } = await client.auth.resetPasswordForEmail(cleanEmail, {
      ...(typeof window !== 'undefined' ? { redirectTo: window.location.origin } : {}),
    });

    if (error) {
      throw mapSupabaseError(
        error,
        'Unable to send password reset code right now. Please try again.'
      );
    }
  },

  async confirmPasswordReset({
    email,
    code,
    newPassword,
  }: ConfirmPasswordResetInput): Promise<void> {
    ensureOnline();
    const client = getSupabaseClient();

    const cleanEmail = normalizeEmail(email);
    const cleanCode = code.trim();

    const { error: verifyError } = await client.auth.verifyOtp({
      email: cleanEmail,
      token: cleanCode,
      type: 'recovery',
    });

    if (verifyError) {
      throw mapSupabaseError(
        verifyError,
        'Invalid or expired reset code. Please verify the 6-digit code from your email.'
      );
    }

    const { error: updateError } = await client.auth.updateUser({
      password: newPassword,
    });

    if (updateError) {
      throw mapSupabaseError(
        updateError,
        'Unable to update your password. Please request a new reset code.'
      );
    }
  },

  async signOut(): Promise<void> {
    clearSessionPersistencePreference();
    if (!supabase) return;
    try {
      await supabase.auth.signOut();
    } catch {
      // Ignore network errors when clearing local session
    }
  },

  async getCurrentUser(): Promise<AuthUser | null> {
    if (!supabase) return null;
    try {
      if (shouldInvalidateEphemeralSession()) {
        clearSessionPersistencePreference();
        await supabase.auth.signOut().catch(() => undefined);
        return null;
      }

      // Await getSession() first so Supabase finishes any PKCE ?code=... OAuth callback exchange
      const { data: sessionData } = await supabase.auth.getSession();
      if (!sessionData.session) {
        return null;
      }

      const { data, error } = await supabase.auth.getUser();
      if (error || !data.user) {
        return null;
      }

      if (typeof window !== 'undefined') {
        try {
          window.sessionStorage.setItem(TAB_ALIVE_KEY, '1');
        } catch {
          // Ignore
        }
      }

      return toAuthUser(data.user);
    } catch {
      return null;
    }
  },

  onAuthStateChange(callback: (user: AuthUser | null) => void): () => void {
    if (!supabase) return () => undefined;
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((_event, session) => {
      if (session?.user) {
        callback(toAuthUser(session.user));
      } else {
        callback(null);
      }
    });
    return () => {
      subscription.unsubscribe();
    };
  },
};
