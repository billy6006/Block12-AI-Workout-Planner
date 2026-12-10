// HTTP stub server mimicking Stripe REST API + Gemini GenerateContent for live Edge integration tests
import { generateBlueprintFixture } from './fixtures.ts';

export interface StubServerOptions {
  port?: number;
  failStripeCancel?: boolean;
  geminiMode?: 'ok' | 'max_tokens' | 'bad_json' | 'timeout';
}

export function startStubServer(opts: StubServerOptions = {}): {
  port: number;
  close: () => Promise<void>;
  setGeminiMode: (mode: StubServerOptions['geminiMode']) => void;
  setFailStripeCancel: (fail: boolean) => void;
} {
  let geminiMode = opts.geminiMode ?? 'ok';
  let failStripeCancel = opts.failStripeCancel ?? false;

  const handler = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const path = url.pathname;

    // Gemini mock
    if (req.method === 'POST' && /\/v1beta\/models\/[^/]+:generateContent$/.test(path)) {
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

    // Stripe REST mocks
    if (req.method === 'POST' && path === '/v1/customers') {
      return Response.json({ id: 'cus_stub_123', object: 'customer' });
    }
    if (req.method === 'GET' && path === '/v1/customers') {
      return Response.json({ object: 'list', data: [{ id: 'cus_stub_123' }] });
    }
    if (req.method === 'POST' && path === '/v1/checkout/sessions') {
      return Response.json({
        id: 'cs_stub_123',
        url: 'https://checkout.stripe.test/session/cs_stub_123',
      });
    }
    if (req.method === 'GET' && path.startsWith('/v1/checkout/sessions/')) {
      return Response.json({
        id: path.split('/').pop(),
        customer: 'cus_stub_123',
        subscription: 'sub_stub_123',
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
      return Response.json({
        object: 'list',
        data: [
          {
            id: 'sub_stub_123',
            status: 'active',
            cancel_at_period_end: false,
            current_period_start: Math.floor(Date.now() / 1000) - 3600,
            current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400,
            metadata: {},
          },
        ],
      });
    }
    if (req.method === 'GET' && path.startsWith('/v1/subscriptions/')) {
      return Response.json({
        id: path.split('/').pop(),
        status: 'active',
        customer: 'cus_stub_123',
        cancel_at_period_end: false,
        current_period_start: Math.floor(Date.now() / 1000) - 3600,
        current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400,
        metadata: {},
      });
    }
    if (req.method === 'DELETE' && path.startsWith('/v1/subscriptions/')) {
      if (failStripeCancel) {
        return Response.json(
          { error: { message: 'Stripe outage', type: 'api_error' } },
          { status: 500 }
        );
      }
      return Response.json({ id: path.split('/').pop(), status: 'canceled' });
    }

    return Response.json({ error: 'Not mocked' }, { status: 404 });
  };

  const server = Deno.serve({ hostname: '0.0.0.0', port: opts.port ?? 8787 }, handler);
  const addr = server.addr as Deno.NetAddr;
  return {
    port: addr.port,
    close: () => server.shutdown(),
    setGeminiMode: (m) => {
      geminiMode = m ?? 'ok';
    },
    setFailStripeCancel: (f) => {
      failStripeCancel = f;
    },
  };
}
