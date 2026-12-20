import { createClient, type SupabaseClient } from '@supabase/supabase-js';

const DEFAULT_SUPABASE_URL = 'https://nrdrxlzfzhmsgbzmzoqc.supabase.co';

const rawUrl =
  (typeof import.meta !== 'undefined' &&
    (import.meta.env?.VITE_SUPABASE_URL || import.meta.env?.NEXT_PUBLIC_SUPABASE_URL)) ||
  DEFAULT_SUPABASE_URL;

export const supabaseUrl =
  String(rawUrl).trim().replace(/\/+$/, '') || DEFAULT_SUPABASE_URL;

const rawAnonKey =
  typeof import.meta !== 'undefined'
    ? import.meta.env?.VITE_SUPABASE_ANON_KEY || import.meta.env?.NEXT_PUBLIC_SUPABASE_ANON_KEY
    : undefined;

const trimmedAnonKey = typeof rawAnonKey === 'string' ? rawAnonKey.trim() : '';
const placeholderKeys = new Set([
  '',
  'your-anon-key',
  'YOUR_SUPABASE_ANON_KEY',
  'MY_SUPABASE_ANON_KEY',
]);

export const supabaseAnonKey =
  !placeholderKeys.has(trimmedAnonKey) ? trimmedAnonKey : undefined;

export const hasSupabaseAnonKey = Boolean(supabaseAnonKey);

// Capture any OAuth callback error before Supabase cleans the URL params
export const initialOAuthCallbackError: string | null = (() => {
  if (typeof window === 'undefined') return null;
  try {
    const searchParams = new URLSearchParams(window.location.search);
    const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    const rawError =
      searchParams.get('error') ||
      hashParams.get('error') ||
      searchParams.get('error_code') ||
      hashParams.get('error_code');
    const rawDesc =
      searchParams.get('error_description') || hashParams.get('error_description');
    if (!rawError) return null;
    if (rawError === 'access_denied') {
      return 'Sign-in was cancelled. Please try again or use your email and password.';
    }
    return rawDesc
      ? `Authentication failed: ${rawDesc}`
      : `Authentication failed: ${rawError}`;
  } catch {
    return null;
  }
})();

export const supabase: SupabaseClient | null =
  supabaseUrl && supabaseAnonKey
    ? createClient(supabaseUrl, supabaseAnonKey, {
        auth: {
          persistSession: true,
          autoRefreshToken: true,
          detectSessionInUrl: true,
          flowType: 'pkce',
        },
        realtime: {
          params: {
            eventsPerSecond: 10,
          },
        },
      })
    : null;
