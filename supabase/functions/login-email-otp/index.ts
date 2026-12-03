import { createClient } from 'npm:@supabase/supabase-js@2';
import { createLoginHandler } from './handler.ts';

// Each operation gets an isolated client: auth calls must never replace the
// service-role client's Authorization header with a user's session.
Deno.serve(createLoginHandler({
  url: Deno.env.get('SUPABASE_URL')!,
  anonKey: Deno.env.get('SUPABASE_ANON_KEY')!,
  serviceKey: Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  origins: (Deno.env.get('APP_ALLOWED_ORIGINS') || '').split(',').map(s => s.trim()).filter(Boolean),
  createClient,
}));
