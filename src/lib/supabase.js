import { createClient } from '@supabase/supabase-js';
import { parseAuthFlowFromHash } from './auth-flow.js';

// Capture hash synchronously before Supabase detectSessionInUrl modifies window.location.hash
export const initialAuthHashInfo = parseAuthFlowFromHash(
  typeof window !== 'undefined' ? window.location.hash : '',
);

const url = import.meta.env.VITE_SUPABASE_URL?.trim();
const key = import.meta.env.VITE_SUPABASE_ANON_KEY?.trim();

export const supabase = url && key ? createClient(url, key, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
}) : null;

export const cloudMode = Boolean(supabase);
