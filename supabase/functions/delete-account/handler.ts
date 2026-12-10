import type { User } from '@supabase/supabase-js';
import {
  createServiceClient,
  createStripeClient,
  handleOptions,
  jsonResponse,
  verifyRecentAmr,
  verifyUserJwt,
} from '../_shared/runtime.ts';
import type { SubscriptionRow } from '../generate-plan/handler.ts';

export interface DeleteAccountDeps {
  getEnv: (name: string) => string | undefined;
  verifyJwt: (
    authHeader: string | null
  ) => Promise<{ ok: true; user: User; token: string } | { ok: false }>;
  getSubscription: (userId: string) => Promise<SubscriptionRow>;
  cancelStripeSubscription: (subId: string) => Promise<void>;
  deleteAuthUser: (userId: string) => Promise<void>;
  nowSeconds?: () => number;
}

function isAlreadyCanceledError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const record = err as Record<string, unknown>;
  if (record.code === 'resource_missing') return true;
  const msg = typeof record.message === 'string' ? record.message.toLowerCase() : '';
  return msg.includes('already canceled') || msg.includes('no such subscription');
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
  const needsCancel = Boolean(
    !sub.is_comped &&
      sub.stripe_subscription_id &&
      (sub.status === 'active' || sub.status === 'in_grace_period')
  );

  if (needsCancel && sub.stripe_subscription_id) {
    try {
      await deps.cancelStripeSubscription(sub.stripe_subscription_id);
    } catch (err) {
      if (!isAlreadyCanceledError(err)) {
        return jsonResponse(
          req,
          502,
          {
            error_code: 'billing_cancel_failed',
            message:
              'Could not cancel your Stripe subscription automatically. Please cancel via Manage Subscription (Stripe Portal) before deleting your account.',
          },
          allowedOrigins
        );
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
    getSubscription: async (userId) => {
      const { data, error } = await client.rpc('service_get_subscription', { p_uid: userId });
      if (error || !data) return { found: false, is_comped: false };
      return data as SubscriptionRow;
    },
    cancelStripeSubscription: async (subId) => {
      await stripe.subscriptions.cancel(subId);
    },
    deleteAuthUser: async (userId) => {
      const { error } = await client.auth.admin.deleteUser(userId);
      if (error) {
        throw new Error(error.message);
      }
    },
  };
}
