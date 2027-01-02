import { createClient, type SupabaseClient } from '@supabase/supabase-js';

let cachedClient: SupabaseClient | null | undefined;

function readSupabaseConfig() {
  const url = import.meta.env.VITE_SUPABASE_URL?.trim();
  const key = import.meta.env.VITE_SUPABASE_ANON_KEY?.trim();
  return url && key ? { url, key } : null;
}

export function isSupabaseConfigured(): boolean {
  return readSupabaseConfig() !== null;
}

export function getSupabaseClient(): SupabaseClient | null {
  if (cachedClient !== undefined) {
    return cachedClient;
  }
  const config = readSupabaseConfig();
  if (!config) {
    cachedClient = null;
    return null;
  }

  cachedClient = createClient(config.url, config.key, {
    auth: {
      storage: typeof window !== 'undefined' ? window.localStorage : undefined,
      persistSession: true,
      autoRefreshToken: false,
      detectSessionInUrl: true,
    },
  });
  return cachedClient;
}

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
