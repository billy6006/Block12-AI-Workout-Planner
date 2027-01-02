import { generateBlueprintFixture } from './fixtures.ts';

interface StubServerOptions {
  port?: number;
  trialCheckout?: { userId: string; sessionId: string; onCreate: (params: URLSearchParams) => void };
  customerId?: string;
  subscriptionId?: string;
  failStripeCancel?: boolean;
  geminiMode?: 'ok' | 'max_tokens' | 'bad_json' | 'timeout';
}

interface StubServerStats {
  geminiCalls: number;
  stripeListCalls: number;
  stripeCancelCalls: number;
  canceledSubscriptionIds: string[];
}

export function createStubHandler(opts: StubServerOptions = {}): {
  handler: (req: Request) => Promise<Response>;
  setGeminiMode: (mode: StubServerOptions['geminiMode']) => void;
  setFailStripeCancel: (fail: boolean) => void;
  getStats: () => StubServerStats;
} {
  const defaultCustomerId = opts.customerId ?? 'cus_stub_123';
  const defaultSubscriptionId = opts.subscriptionId ?? 'sub_stub_123';
  let geminiMode = opts.geminiMode ?? 'ok';
  let failStripeCancel = opts.failStripeCancel ?? false;
  let subscriptionCanceled = false;
  const stats: StubServerStats = {
    geminiCalls: 0,
    stripeListCalls: 0,
    stripeCancelCalls: 0,
    canceledSubscriptionIds: [],
  };

  const handler = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const path = url.pathname;

    if (req.method === 'POST' && /\/v1beta\/models\/[^/]+:generateContent$/.test(path)) {
      stats.geminiCalls += 1;
      if (geminiMode === 'timeout') {
        await new Promise((r) => setTimeout(r, 120_000));
        return new Response('{}', { status: 200 });
      }
      if (geminiMode === 'max_tokens') {
        return Response.json({
          candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: '{}' }] } }],
        });
      }
      if (geminiMode === 'bad_json') {
        return Response.json({
          candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'not json' }] } }],
        });
      }
      return Response.json({
        candidates: [
          {
            finishReason: 'STOP',
            content: { parts: [{ text: JSON.stringify(generateBlueprintFixture()) }] },
          },
        ],
        usageMetadata: { thoughtsTokenCount: 0, candidatesTokenCount: 1500 },
      });
    }

    if (req.method === 'POST' && path === '/v1/customers') {
      return Response.json({ id: defaultCustomerId, object: 'customer' });
    }
    if (req.method === 'GET' && path === '/v1/customers') {
      return Response.json({ object: 'list', data: [{ id: defaultCustomerId }] });
    }
    if (req.method === 'GET' && path === '/v1/payment_methods') {
      return Response.json({
        object: 'list',
        has_more: false,
        data: [
          {
            id: 'pm_stub_1',
            object: 'payment_method',
            type: 'card',
            card: { fingerprint: 'fp_stub_' + defaultCustomerId },
          },
        ],
      });
    }
    if (req.method === 'GET' && path === '/v1/checkout/sessions') {
      return Response.json({ object: 'list', has_more: false, data: [] });
    }
    if (req.method === 'POST' && path.startsWith('/v1/checkout/sessions/') && path.endsWith('/expire')) {
      return Response.json({
        id: path.split('/')[3] ?? 'cs_stub_123',
        status: 'expired',
      });
    }
    if (req.method === 'POST' && path === '/v1/checkout/sessions') {
      if (opts.trialCheckout) opts.trialCheckout.onCreate(new URLSearchParams(await req.text()));
      return Response.json({
        id: opts.trialCheckout?.sessionId ?? 'cs_stub_123',
        url: 'https://checkout.stripe.test/session/' + (opts.trialCheckout?.sessionId ?? 'cs_stub_123'),
      });
    }
    if (req.method === 'GET' && path.startsWith('/v1/checkout/sessions/')) {
      return Response.json({
        id: path.split('/').pop(),
        customer: defaultCustomerId,
        subscription: defaultSubscriptionId,
        client_reference_id: url.searchParams.get('uid') ?? 'user-1',
        metadata: {},
      });
    }
    if (req.method === 'POST' && path === '/v1/billing_portal/sessions') {
      return Response.json({
        id: 'bps_stub_123',
        url: 'https://billing.stripe.test/portal/bps_stub_123',
      });
    }
    if (req.method === 'GET' && path === '/v1/subscriptions') {
      stats.stripeListCalls += 1;
      const requestedCustomer = url.searchParams.get('customer');
      if (opts.trialCheckout || (requestedCustomer !== null && requestedCustomer !== defaultCustomerId)) {
        return Response.json({ object: 'list', has_more: false, data: [] });
      }
      return Response.json({
        object: 'list',
        has_more: false,
        data: [
          {
            id: defaultSubscriptionId,
            customer: defaultCustomerId,
            status: subscriptionCanceled ? 'canceled' : 'active',
            cancel_at_period_end: false,
            current_period_start: Math.floor(Date.now() / 1000) - 3600,
            current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400,
            metadata: {},
          },
        ],
      });
    }
    if (req.method === 'GET' && path.startsWith('/v1/subscriptions/')) {
      const subId = path.slice('/v1/subscriptions/'.length);
      if (subId !== defaultSubscriptionId) {
        return Response.json(
          {
            error: {
              message: 'No such subscription',
              type: 'invalid_request_error',
              code: 'resource_missing',
            },
          },
          { status: 404 }
        );
      }
      if (opts.trialCheckout) {
        const start = Math.floor(Date.now() / 1000) - 60;
        return Response.json({
          id: defaultSubscriptionId, customer: defaultCustomerId, status: 'trialing',
          cancel_at_period_end: false, current_period_start: start, current_period_end: start + 14 * 86400,
          metadata: { supabase_user_id: opts.trialCheckout.userId },
        });
      }
      return Response.json({
        id: defaultSubscriptionId,
        status: subscriptionCanceled ? 'canceled' : 'active',
        customer: defaultCustomerId,
        cancel_at_period_end: false,
        current_period_start: Math.floor(Date.now() / 1000) - 3600,
        current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400,
        metadata: {},
      });
    }
    if (req.method === 'DELETE' && path.startsWith('/v1/subscriptions/')) {
      const subId = path.slice('/v1/subscriptions/'.length);
      if (subId !== defaultSubscriptionId) {
        return Response.json(
          {
            error: {
              message: 'No such subscription',
              type: 'invalid_request_error',
              code: 'resource_missing',
            },
          },
          { status: 404 }
        );
      }
      if (failStripeCancel) {
        return Response.json(
          { error: { message: 'Stripe outage', type: 'api_error' } },
          { status: 500 }
        );
      }
      subscriptionCanceled = true;
      stats.stripeCancelCalls += 1;
      stats.canceledSubscriptionIds.push(subId);
      return Response.json({ id: defaultSubscriptionId, status: 'canceled' });
    }

    return Response.json({ error: 'Not mocked' }, { status: 404 });
  };

  return {
    handler,
    setGeminiMode: (m) => {
      geminiMode = m ?? 'ok';
    },
    setFailStripeCancel: (f) => {
      failStripeCancel = f;
    },
    getStats: () => ({
      ...stats,
      canceledSubscriptionIds: [...stats.canceledSubscriptionIds],
    }),
  };
}

export function startStubServer(opts: StubServerOptions = {}): {
  port: number;
  close: () => Promise<void>;
  setGeminiMode: (mode: StubServerOptions['geminiMode']) => void;
  setFailStripeCancel: (fail: boolean) => void;
  getStats: () => StubServerStats;
} {
  const { handler, setGeminiMode, setFailStripeCancel, getStats } = createStubHandler(opts);
  const server = Deno.serve({ hostname: '127.0.0.1', port: opts.port ?? 8787 }, handler);
  const addr = server.addr as Deno.NetAddr;
  return {
    port: addr.port,
    close: () => server.shutdown(),
    setGeminiMode,
    setFailStripeCancel,
    getStats,
  };
}
