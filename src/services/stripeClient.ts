import { isSafeStripeRedirectUrl } from './entitlementCandidate.ts';
import { getSupabaseClient } from './supabaseClient.ts';

export class InvalidSubscriptionResponseError extends Error {
  constructor(message = 'Unable to verify subscription status.') {
    super(message);
    this.name = 'InvalidSubscriptionResponseError';
  }
}

export interface ReconcileResult {
  status: 'active' | 'in_grace_period' | 'expired' | 'none';
  cached: boolean;
  is_comped?: boolean;
}

interface StripeClientDeps {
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

  let rawPayload: unknown;
  let invalidJson = false;
  try {
    rawPayload = await resp.json();
  } catch {
    invalidJson = true;
    rawPayload = {};
  }
  const isPlainObject =
    !invalidJson &&
    rawPayload !== null &&
    typeof rawPayload === 'object' &&
    !Array.isArray(rawPayload);
  const payload = (isPlainObject ? rawPayload : {}) as Record<string, unknown>;
  if (!resp.ok) {
    const message =
      typeof payload.message === 'string'
        ? payload.message
        : `Billing request failed (HTTP ${resp.status}).`;
    throw new Error(message);
  }
  if (!isPlainObject) {
    throw new InvalidSubscriptionResponseError('Unable to verify subscription status.');
  }
  return payload;
}

export async function startProCheckout(
  customDeps?: Partial<StripeClientDeps>
): Promise<string> {
  const deps = { ...getDefaultDeps(), ...customDeps };
  const payload = await callStripeBilling({ action: 'checkout' }, deps);
  if (typeof payload.url !== 'string' || !payload.url || !isSafeStripeRedirectUrl(payload.url)) {
    throw new Error('Invalid Stripe Checkout redirect URL.');
  }
  deps.assignLocation(payload.url);
  return payload.url;
}

export async function openCustomerPortal(
  customDeps?: Partial<StripeClientDeps>
): Promise<string> {
  const deps = { ...getDefaultDeps(), ...customDeps };
  const payload = await callStripeBilling({ action: 'portal' }, deps);
  if (typeof payload.url !== 'string' || !payload.url || !isSafeStripeRedirectUrl(payload.url)) {
    throw new Error('Invalid Stripe Customer Portal redirect URL.');
  }
  deps.assignLocation(payload.url);
  return payload.url;
}

const VALID_RECONCILE_STATUSES = new Set<ReconcileResult['status']>([
  'active',
  'in_grace_period',
  'expired',
  'none',
]);

export async function reconcileSubscription(
  sessionId?: string,
  customDeps?: Partial<StripeClientDeps>
): Promise<ReconcileResult> {
  const deps = { ...getDefaultDeps(), ...customDeps };
  const payload = await callStripeBilling(
    sessionId ? { action: 'reconcile', sessionId } : { action: 'reconcile' },
    deps
  );
  if (
    typeof payload.status !== 'string' ||
    !VALID_RECONCILE_STATUSES.has(payload.status as ReconcileResult['status'])
  ) {
    throw new InvalidSubscriptionResponseError('Unable to verify subscription status.');
  }
  return {
    status: payload.status as ReconcileResult['status'],
    cached: Boolean(payload.cached),
    is_comped: Boolean(payload.is_comped),
  };
}

export function callSubscriptionBilling(userId: string, body: Record<string, unknown>) {
  return callStripeBilling(body, {
    ...getDefaultDeps(),
    getAccessToken: async () => {
      const client = getSupabaseClient();
      const session = (await client?.auth.getSession())?.data.session;
      return session?.user.id === userId ? session.access_token : null;
    },
  });
}
