import { getSupabaseClient } from './supabaseClient.ts';

export interface ReconcileResult {
  status: 'active' | 'in_grace_period' | 'expired' | 'none';
  cached: boolean;
  is_comped?: boolean;
}

export interface StripeClientDeps {
  getAccessToken: () => Promise<string | null>;
  fetchImpl: typeof fetch;
  assignLocation: (url: string) => void;
  supabaseUrl: string;
  anonKey: string;
}

function getDefaultDeps(): StripeClientDeps {
  return {
    getAccessToken: async () => {
      const client = getSupabaseClient();
      if (!client) return null;
      const { data } = await client.auth.getSession();
      return data.session?.access_token ?? null;
    },
    fetchImpl: (input, init) => fetch(input, init),
    assignLocation: (url: string) => {
      window.location.assign(url);
    },
    supabaseUrl: (import.meta.env.VITE_SUPABASE_URL ?? '').trim().replace(/\/+$/, ''),
    anonKey: (import.meta.env.VITE_SUPABASE_ANON_KEY ?? '').trim(),
  };
}

async function callStripeBilling(
  body: Record<string, unknown>,
  deps: StripeClientDeps
): Promise<Record<string, unknown>> {
  const token = await deps.getAccessToken();
  if (!token || !deps.supabaseUrl) {
    throw new Error('Sign in required to access Pro billing.');
  }

  const resp = await deps.fetchImpl(`${deps.supabaseUrl}/functions/v1/stripe-billing`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      apikey: deps.anonKey,
    },
    body: JSON.stringify(body),
  });

  const payload = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
  if (!resp.ok) {
    const message =
      typeof payload.message === 'string'
        ? payload.message
        : `Billing request failed (HTTP ${resp.status}).`;
    throw new Error(message);
  }
  return payload;
}

export async function startProCheckout(
  customDeps?: Partial<StripeClientDeps>
): Promise<string> {
  const deps = { ...getDefaultDeps(), ...customDeps };
  const payload = await callStripeBilling({ action: 'checkout' }, deps);
  if (typeof payload.url !== 'string' || !payload.url) {
    throw new Error('Missing Stripe Checkout URL.');
  }
  deps.assignLocation(payload.url);
  return payload.url;
}

export async function openCustomerPortal(
  customDeps?: Partial<StripeClientDeps>
): Promise<string> {
  const deps = { ...getDefaultDeps(), ...customDeps };
  const payload = await callStripeBilling({ action: 'portal' }, deps);
  if (typeof payload.url !== 'string' || !payload.url) {
    throw new Error('Missing Stripe Customer Portal URL.');
  }
  deps.assignLocation(payload.url);
  return payload.url;
}

export async function reconcileSubscription(
  sessionId?: string,
  customDeps?: Partial<StripeClientDeps>
): Promise<ReconcileResult> {
  const deps = { ...getDefaultDeps(), ...customDeps };
  const payload = await callStripeBilling(
    sessionId ? { action: 'reconcile', sessionId } : { action: 'reconcile' },
    deps
  );
  return {
    status: (payload.status as ReconcileResult['status']) ?? 'none',
    cached: Boolean(payload.cached),
    is_comped: Boolean(payload.is_comped),
  };
}
