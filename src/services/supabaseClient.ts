import { createClient, type SupabaseClient } from '@supabase/supabase-js';

let cachedClient: SupabaseClient | null | undefined;

export function isSupabaseConfigured(): boolean {
  const url = import.meta.env.VITE_SUPABASE_URL?.trim();
  const key = import.meta.env.VITE_SUPABASE_ANON_KEY?.trim();
  return Boolean(url && key);
}

/** Lazily initializes an offline-resilient Supabase browser client with manual refresh lifecycle. */
export function getSupabaseClient(): SupabaseClient | null {
  if (cachedClient !== undefined) {
    return cachedClient;
  }
  const url = import.meta.env.VITE_SUPABASE_URL?.trim();
  const key = import.meta.env.VITE_SUPABASE_ANON_KEY?.trim();
  if (!url || !key) {
    cachedClient = null;
    return null;
  }

  cachedClient = createClient(url, key, {
    auth: {
      storage: typeof window !== 'undefined' ? window.localStorage : undefined,
      persistSession: true,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });
  return cachedClient;
}

export function resetSupabaseClientForTests(): void {
  cachedClient = undefined;
}

/** Starts token auto-refresh only while online and visible, without blocking offline cold boots. */
export function bindOnlineAuthRefresh(client: SupabaseClient | null): () => void {
  if (!client || typeof window === 'undefined' || typeof document === 'undefined') {
    return () => {};
  }

  const syncRefreshState = () => {
    const isOnline = typeof navigator === 'undefined' ? true : navigator.onLine;
    const isVisible = document.visibilityState === 'visible';
    if (isOnline && isVisible) {
      void client.auth.startAutoRefresh();
    } else {
      void client.auth.stopAutoRefresh();
    }
  };

  syncRefreshState();
  window.addEventListener('online', syncRefreshState);
  window.addEventListener('offline', syncRefreshState);
  document.addEventListener('visibilitychange', syncRefreshState);

  return () => {
    window.removeEventListener('online', syncRefreshState);
    window.removeEventListener('offline', syncRefreshState);
    document.removeEventListener('visibilitychange', syncRefreshState);
    void client.auth.stopAutoRefresh();
  };
}
