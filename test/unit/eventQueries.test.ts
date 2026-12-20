import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
import { SosClient } from '../../src/client';
import { EventRecoveryRequest, EventRecoveryStatus, Probabilities, SosClientConfig } from '../../src/types';

// The API, stubbed at fetch: what the client asks for and how it reads the answer.
type Call = { url: string; method: string; headers: Record<string, string> };

function stubFetch(status: number, body: unknown): { calls: Call[] } {
  const calls: Call[] = [];
  mock.method(globalThis, 'fetch', async (url: string, init?: { method?: string; headers?: Record<string, string> }) => {
    calls.push({ url, method: init?.method ?? 'GET', headers: init?.headers ?? {} });
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  });
  return { calls };
}

const client = (config: Partial<SosClientConfig> = {}) =>
  new SosClient({ accessToken: 'key', amqpHost: 'amqp://unused', apiHost: 'https://api.example', ...config });

const EVENT = 'sr:match:72065192';
const ESCAPED = 'sr%3Amatch%3A72065192';

// Shaped as the server's /v1/probabilities/{eventId}/json answers, and typed, so the type tracks the wire.
const PROBABILITIES: Probabilities = {
  eventId: 'match:72065192',
  productId: 1,
  timestamp: 1765879200000,
  generatedAt: '2026-12-16T10:00:00.000Z',
  markets: [
    {
      id: '186',
      status: 1,
      outcomes: [
        { id: '4', active: true, odds: 1.5, probabilities: 0.6667 },
        { id: '5', active: true, odds: 3, probabilities: 0.3333 },
      ],
    },
    {
      id: '1510',
      specifiers: 'total=2.5|roundnr=1',
      status: -1,
      outcomes: [
        { id: '12', active: false, odds: 1.9, probabilities: 0.5263 },
        { id: '13', active: false, odds: 2.1, probabilities: 0.4737 },
      ],
    },
  ],
};

const ACCEPTED: EventRecoveryRequest = {
  requestId: 'req-1',
  eventId: 'match:72065192',
  producerId: 1,
  kind: 'odds',
  queue: 'swa.sos.partner.p1',
  estimatedMessages: 1,
  status: 'accepted',
};

describe('the current prices of one event', () => {
  afterEach(() => mock.restoreAll());

  it('reads every market of the event for the client sport, live by default', async () => {
    const { calls } = stubFetch(200, PROBABILITIES);

    assert.deepEqual(await client().getProbabilities(EVENT), PROBABILITIES);
    assert.equal(calls[0].url, `https://api.example/sos/mma/v1/probabilities/${ESCAPED}/json?sport=mma`);
    assert.equal(calls[0].method, 'GET');
    assert.equal(calls[0].headers['X-API-Key'], 'key');
  });

  it('narrows to one market and to one line of it, escaping each part of the path', async () => {
    const { calls } = stubFetch(200, PROBABILITIES);

    await client({ sport: 'boxing' }).getProbabilities(EVENT, { marketId: 186 });
    await client({ sport: 'boxing' }).getProbabilities(EVENT, { marketId: '1510', specifiers: 'total=2.5|roundnr=1' });

    assert.deepEqual(calls.map(c => c.url), [
      `https://api.example/sos/boxing/v1/probabilities/${ESCAPED}/186/json?sport=boxing`,
      `https://api.example/sos/boxing/v1/probabilities/${ESCAPED}/1510/total%3D2.5%7Croundnr%3D1/json?sport=boxing`,
    ]);
  });

  it('reads the pre-match book when asked', async () => {
    const { calls } = stubFetch(200, { ...PROBABILITIES, productId: 3 });

    const prices = await client().getProbabilities(EVENT, { product: 'prematch' });

    assert.equal(calls[0].url, `https://api.example/sos/mma/v1/probabilities/${ESCAPED}/json?sport=mma&product=prematch`);
    assert.equal(prices?.productId, 3);
  });

  it('answers null when the feed holds no odds for the event', async () => {
    stubFetch(404, { error: 'No odds held for this event' });
    assert.equal(await client().getProbabilities(EVENT), null);
  });

  it('refuses a line without its market, and a product it does not know, before asking the server', async () => {
    const { calls } = stubFetch(200, PROBABILITIES);

    await assert.rejects(client().getProbabilities(EVENT, { specifiers: 'total=2.5' }), { message: /specifiers need a marketId/ });
    await assert.rejects(client().getProbabilities(EVENT, { product: 'pre' as never }), { message: /product is live or prematch/ });
    assert.equal(calls.length, 0);
  });

  it('reports a refusal with the server reason', async () => {
    stubFetch(403, { error: 'Event not permitted' });
    await assert.rejects(client().getProbabilities(EVENT), {
      message: `SOS API 403 for https://api.example/sos/mma/v1/probabilities/${ESCAPED}/json?sport=mma: Event not permitted`,
    });
  });
});

describe('a replay of one event', () => {
  afterEach(() => mock.restoreAll());

  it('asks for the current prices of the live book and resolves to the accepted request', async () => {
    const { calls } = stubFetch(202, ACCEPTED);

    assert.deepEqual(await client().recoverEvent(EVENT), ACCEPTED);
    assert.equal(calls[0].url, `https://api.example/sos/mma/recovery/odds/events/${ESCAPED}/initiate_request?sport=mma`);
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].headers['X-API-Key'], 'key');
  });

  it('asks for the settled state of the pre-match book', async () => {
    const { calls } = stubFetch(202, { ...ACCEPTED, producerId: 3, kind: 'stateful_messages' });

    const request = await client({ sport: 'boxing' }).recoverStatefulMessages(EVENT, { product: 'prematch' });

    assert.equal(calls[0].url, `https://api.example/sos/boxing/pre/recovery/stateful_messages/events/${ESCAPED}/initiate_request?sport=boxing`);
    assert.equal(request.kind, 'stateful_messages');
  });

  it('names the configured durable queue as the place to replay into', async () => {
    const { calls } = stubFetch(202, ACCEPTED);

    await client({ queue: 'swa.sos.partner.p1' }).recoverEvent(EVENT);

    assert.equal(new URL(calls[0].url).searchParams.get('consumer_queue'), 'swa.sos.partner.p1');
  });

  it('names the queue the connection consumes from once it is connected', async () => {
    const { calls } = stubFetch(202, { ...ACCEPTED, queue: 'amq.gen-AbCdEfGhIjKlMnOpQrStUv' });
    const connected = client({ queue: 'swa.sos.partner.p1' });
    // What consumer.start() records for the queue it consumes.
    (connected as unknown as { consumer: { queueName: string } }).consumer.queueName = 'amq.gen-AbCdEfGhIjKlMnOpQrStUv';

    await connected.recoverEvent(EVENT);

    assert.equal(new URL(calls[0].url).searchParams.get('consumer_queue'), 'amq.gen-AbCdEfGhIjKlMnOpQrStUv');
  });

  it('turns a refusal into an error with the server reason', async () => {
    stubFetch(403, { error: 'An HTTP-only partner has no queue to replay into: read fixtures and probabilities over HTTP' });
    await assert.rejects(client().recoverEvent(EVENT), { message: /^SOS API 403 for .*: An HTTP-only partner has no queue to replay into/ });
  });

  it('turns a failure without a body into an error naming the status and the url', async () => {
    mock.method(globalThis, 'fetch', async () => new Response('Bad Gateway', { status: 502 }));
    await assert.rejects(client().recoverEvent(EVENT), {
      message: `SOS API 502 for https://api.example/sos/mma/recovery/odds/events/${ESCAPED}/initiate_request?sport=mma`,
    });
  });

  it('reads where the replay has got to on the book it was asked for, and null for a request the server does not know', async () => {
    const status: EventRecoveryStatus = {
      requestId: 'req-1',
      eventId: 'match:72065192',
      kind: 'odds',
      queue: 'swa.sos.partner.p1',
      status: 'completed',
      totalMessages: 1,
      replayedMessages: 1,
      startedAt: '2026-12-16T10:00:00.000Z',
      completedAt: '2026-12-16T10:00:01.000Z',
    };
    const found = stubFetch(200, status);
    assert.deepEqual(await client().getEventRecoveryStatus(EVENT, 'req-1'), status);
    await client().getEventRecoveryStatus(EVENT, 'req-1', { product: 'prematch' });
    assert.deepEqual(found.calls.map(c => c.url), [
      `https://api.example/sos/mma/recovery/events/${ESCAPED}/status?sport=mma&request_id=req-1`,
      `https://api.example/sos/mma/pre/recovery/events/${ESCAPED}/status?sport=mma&request_id=req-1`,
    ]);
    mock.restoreAll();

    stubFetch(404, { error: 'Recovery request not found' });
    assert.equal(await client().getEventRecoveryStatus(EVENT, 'req-0'), null);
  });

  it('follows a configured API base path', async () => {
    const { calls } = stubFetch(202, ACCEPTED);
    const gateway = client({ apiBasePath: '/partner/sos', sport: 'boxing' });

    await gateway.recoverEvent(EVENT);
    await gateway.getProbabilities(EVENT);
    await gateway.getEventRecoveryStatus(EVENT, 'req-1');

    assert.deepEqual(calls.map(c => c.url), [
      `https://api.example/partner/sos/recovery/odds/events/${ESCAPED}/initiate_request?sport=boxing`,
      `https://api.example/partner/sos/v1/probabilities/${ESCAPED}/json?sport=boxing`,
      `https://api.example/partner/sos/recovery/events/${ESCAPED}/status?sport=boxing&request_id=req-1`,
    ]);
  });
});
