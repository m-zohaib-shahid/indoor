# AGENTS.md

## Supabase backend

This project uses [Supabase](https://supabase.com) for authentication (email/password, OTP verification, password reset, Google & GitHub OAuth) and Realtime presence (`live-indoor-users` broadcast + presence channel).

- **Project URL:** `https://nrdrxlzfzhmsgbzmzoqc.supabase.co`
- **Client helper:** `src/lib/supabase.ts` (`@supabase/supabase-js`)
- **Credentials:** app code reads `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` from `.env.local` (or deployment environment variables). Never hardcode or commit keys.
