import type { User } from '@supabase/supabase-js';
import {
  createServiceClient,
  createStripeClient,
  createSubscriptionRpcDeps,
  handleOptions,
  jsonResponse,
  verifyRecentAmr,
  verifyUserJwt,
  type SubscriptionRow,
} from '../_shared/runtime.ts';

interface StripeSubscriptionSummary {
  id: string;
  status: string;
  customer: string | { id: string } | null;
  metadata?: Record<string, string>;
}

interface StripeSubscriptionListPage {
  data: StripeSubscriptionSummary[];
  has_more: boolean;
}

export async function listAllStripeCustomerSubscriptions(
  listPage: (params: {
    customer: string;
    status: 'all';
    limit: number;
    starting_after?: string;
  }) => Promise<StripeSubscriptionListPage>,
  customerId: string,
  maxPages = 50
): Promise<StripeSubscriptionSummary[]> {
  const all: StripeSubscriptionSummary[] = [];
  let startingAfter: string | undefined;

  for (let page = 0; page < maxPages; page++) {
    const res = await listPage({
      customer: customerId,
      status: 'all',
      limit: 100,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    });
    if (!res || !Array.isArray(res.data) || typeof res.has_more !== 'boolean') {
      throw new Error('Incomplete Stripe subscription list response');
    }
    all.push(...res.data);
    if (res.has_more === false) {
      return all;
    }
    const lastId = res.data[res.data.length - 1]?.id;
    if (!lastId || lastId === startingAfter) {
      throw new Error('Stripe subscription pagination did not advance');
    }
    startingAfter = lastId;
  }

  throw new Error('Stripe subscription list exceeded pagination limit');
}
export interface DeleteAccountDeps {
  getEnv: (name: string) => string | undefined;
  verifyJwt: (
    authHeader: string | null
  ) => Promise<{ ok: true; user: User; token: string } | { ok: false }>;
  getSubscription: (userId: string) => Promise<SubscriptionRow>;
  retrieveStripeSubscription: (subId: string) => Promise<StripeSubscriptionSummary>;
  listStripeCustomerSubscriptions: (customerId: string) => Promise<StripeSubscriptionSummary[]>;
  cancelStripeSubscription: (subId: string) => Promise<void>;
  deleteAuthUser: (userId: string) => Promise<void>;
  listLinkedCustomerIds?: (userId: string) => Promise<string[]>;
  expireOpenCheckoutSessions?: (customerId: string) => Promise<void>;
  nowSeconds?: () => number;
}

const TERMINAL_STRIPE_STATUSES = new Set(['canceled', 'incomplete_expired']);

function isAlreadyCanceledError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const record = err as Record<string, unknown>;
  const msg = typeof record.message === 'string' ? record.message.toLowerCase() : '';
  return msg.includes('already canceled');
}

function getCustomerId(customer: string | { id: string } | null): string | null {
  if (typeof customer === 'string' && customer.length > 0) return customer;
  if (customer && typeof customer === 'object' && typeof customer.id === 'string' && customer.id) {
    return customer.id;
  }
  return null;
}

function isOwnedByAccount(
  stripeSub: StripeSubscriptionSummary,
  userId: string,
  expectedCustomerId: string | null
): boolean {
  const metaUid = stripeSub.metadata?.supabase_user_id?.trim() || undefined;
  if (metaUid && metaUid !== userId) return false;
  const subCustId = getCustomerId(stripeSub.customer);
  if (expectedCustomerId && subCustId && subCustId !== expectedCustomerId) return false;
  return Boolean(
    metaUid === userId || (expectedCustomerId && subCustId === expectedCustomerId)
  );
}

function billingBlockResponse(req: Request, allowedOrigins?: string): Response {
  return jsonResponse(
    req,
    502,
    {
      error_code: 'billing_cancel_failed',
      message:
        'Could not verify or cancel your Stripe subscription automatically. Please check Manage Subscription (Stripe Portal) before deleting your account.',
    },
    allowedOrigins
  );
}

export async function handleDeleteAccountRequest(
  req: Request,
  deps: DeleteAccountDeps
): Promise<Response> {
  const allowedOrigins = deps.getEnv('ALLOWED_WEB_ORIGINS');
  if (req.method === 'OPTIONS') {
    return handleOptions(req, allowedOrigins);
  }
  if (req.method !== 'POST') {
    return jsonResponse(
      req,
      405,
      { error_code: 'method_not_allowed', message: 'Method not allowed.' },
      allowedOrigins
    );
  }

  const auth = await deps.verifyJwt(req.headers.get('authorization'));
  if (!auth.ok) {
    return jsonResponse(
      req,
      401,
      { error_code: 'unauthorized', message: 'Sign in required.' },
      allowedOrigins
    );
  }

  const nowSeconds = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  if (!verifyRecentAmr(auth.token, nowSeconds(), 300)) {
    return jsonResponse(
      req,
      403,
      {
        error_code: 'reauth_required',
        message: 'Recent password or 6-digit email verification (< 5 minutes) is required before deleting your account.',
      },
      allowedOrigins
    );
  }

  const sub = await deps.getSubscription(auth.user.id);
  const expectedCustomerId = sub.stripe_customer_id ?? null;
  const knownSubId = sub.stripe_subscription_id ?? null;
  const customerIds = new Set<string>();
  if (expectedCustomerId) customerIds.add(expectedCustomerId);
  if (deps.listLinkedCustomerIds) {
    try {
      const linked = await deps.listLinkedCustomerIds(auth.user.id);
      for (const cid of linked) {
        if (cid.trim()) customerIds.add(cid.trim());
      }
    } catch {
      return billingBlockResponse(req, allowedOrigins);
    }
  }

  if (customerIds.size > 0 || knownSubId) {
    const subsById = new Map<string, StripeSubscriptionSummary>();
    try {
      for (const cid of customerIds) {
        if (deps.expireOpenCheckoutSessions) {
          await deps.expireOpenCheckoutSessions(cid);
        }
        const listed = await deps.listStripeCustomerSubscriptions(cid);
        for (const item of listed) {
          subsById.set(item.id, item);
        }
      }
      if (knownSubId && !subsById.has(knownSubId)) {
        const fetched = await deps.retrieveStripeSubscription(knownSubId);
        if (!fetched || fetched.id !== knownSubId) {
          return billingBlockResponse(req, allowedOrigins);
        }
        subsById.set(fetched.id, fetched);
      }
    } catch {
      return billingBlockResponse(req, allowedOrigins);
    }

    for (const stripeSub of subsById.values()) {
      const subCust = getCustomerId(stripeSub.customer);
      const matchedExpectedCust = subCust && customerIds.has(subCust) ? subCust : expectedCustomerId;
      if (!isOwnedByAccount(stripeSub, auth.user.id, matchedExpectedCust)) {
        return billingBlockResponse(req, allowedOrigins);
      }
    }

    for (const stripeSub of subsById.values()) {
      if (!TERMINAL_STRIPE_STATUSES.has(stripeSub.status)) {
        try {
          await deps.cancelStripeSubscription(stripeSub.id);
        } catch (err) {
          if (!isAlreadyCanceledError(err)) {
            return billingBlockResponse(req, allowedOrigins);
          }
        }
      }
    }
  }

  await deps.deleteAuthUser(auth.user.id);
  return jsonResponse(req, 200, { deleted: true }, allowedOrigins);
}

export function createLiveDeleteAccountDeps(): DeleteAccountDeps {
  const client = createServiceClient();
  const stripeSecret = Deno.env.get('STRIPE_SECRET_KEY')?.trim() ?? '';
  const stripeBase = Deno.env.get('STRIPE_API_BASE_URL')?.trim();
  const stripe = createStripeClient(stripeSecret, stripeBase);

  return {
    getEnv: (name) => Deno.env.get(name),
    verifyJwt: (authHeader) => verifyUserJwt(client.auth, authHeader),
    getSubscription: createSubscriptionRpcDeps(client).getSubscription,
    retrieveStripeSubscription: async (subId) =>
      (await stripe.subscriptions.retrieve(subId)) as unknown as StripeSubscriptionSummary,
    listStripeCustomerSubscriptions: (customerId) =>
      listAllStripeCustomerSubscriptions(
        (params) =>
          stripe.subscriptions.list(params) as unknown as Promise<StripeSubscriptionListPage>,
        customerId
      ),
    cancelStripeSubscription: async (subId) => {
      await stripe.subscriptions.cancel(subId);
    },
    listLinkedCustomerIds: async (userId) => {
      const { data, error } = await client.rpc('service_get_account_billing_snapshot', { p_uid: userId });
      if (error || !data || typeof data !== 'object') return [];
      const rec = data as { stripe_customer_id?: unknown; checkout_customer_ids?: unknown };
      const out = new Set<string>();
      if (typeof rec.stripe_customer_id === 'string' && rec.stripe_customer_id.trim()) {
        out.add(rec.stripe_customer_id.trim());
      }
      if (Array.isArray(rec.checkout_customer_ids)) {
        for (const item of rec.checkout_customer_ids) {
          if (typeof item === 'string' && item.trim()) out.add(item.trim());
        }
      }
      return Array.from(out);
    },
    expireOpenCheckoutSessions: async (customerId) => {
      for await (const session of stripe.checkout.sessions.list({
        customer: customerId,
        status: 'open',
        limit: 100,
      })) {
        if (session.id) {
          await stripe.checkout.sessions.expire(session.id).catch(() => undefined);
        }
      }
    },
    deleteAuthUser: async (userId) => {
      const { error } = await client.auth.admin.deleteUser(userId);
      if (error) {
        throw new Error(error.message);
      }
    },
  };
}
