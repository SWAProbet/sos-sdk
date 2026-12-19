import assert from 'node:assert/strict';
import { EventEmitter } from 'events';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import amqplib from 'amqplib';
import { SosClient, statsBindingPatterns } from '../../src/client';
import { AliveEvent, EventActionEvent, EventStatisticsEvent, SosClientConfig } from '../../src/types';
import { detectMessageType, parseSosXml } from '../../src/xml/parser';

const ACTION = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<event_action product="2" event_id="match:76234538" timestamp="1794108109112" sequence="214">
  <action id="1187" change="new" type="strike" competitor="home" target="head" outcome="landed" significant="true" position="distance" round="3" match_time="01:29"/>
</event_action>`;
const TOTALS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<event_statistics product="2" event_id="match:76234538" timestamp="1794108109145" revision="57" final="false">
  <clock round="2" match_time="01:29"/>
  <totals>
    <stat name="knockdowns" home="1" away="0"/>
    <stat name="significant_strikes_landed" home="42" away="31"/>
  </totals>
  <round number="1">
    <stat name="knockdowns" home="1" away="0"/>
  </round>
  <round number="2">
    <stat name="knockdowns" home="0" away="0"/>
  </round>
</event_statistics>`;

describe('the messages of the stats queue', () => {
  it('reads an action', () => {
    assert.equal(detectMessageType(ACTION), 'event_action');
    assert.deepEqual(parseSosXml(ACTION), {
      productId: 2, eventId: 'match:76234538', timestamp: 1794108109112, sequence: 214,
      action: {
        id: '1187', change: 'new', type: 'strike', competitor: 'home', round: 3, matchTime: '01:29', outcome: 'landed', target: 'head',
        technique: undefined, significant: true, position: 'distance', method: undefined, winner: undefined,
      },
    });
  });

  it('reads how a fight ended, and an id that is not a number', () => {
    const end = parseSosXml('<event_action product="2" event_id="swa:boxing:match:12" timestamp="1" sequence="900"><action id="end" change="correction" type="fight_end" winner="away" method="ko" round="3" match_time="02:58"/></event_action>') as EventActionEvent;
    assert.deepEqual([end.action.id, end.action.change, end.action.winner, end.action.method, end.action.competitor], ['end', 'correction', 'away', 'ko', undefined]);
    const punch = parseSosXml('<event_action product="2" event_id="e" timestamp="1" sequence="1"><action id="124108-7-2" change="deleted" type="punch" technique="jab" outcome="missed"/></event_action>') as EventActionEvent;
    assert.deepEqual([punch.action.id, punch.action.change, punch.action.technique, punch.action.significant], ['124108-7-2', 'deleted', 'jab', undefined]);
  });

  it('reads the totals, whole and by round, however few there are', () => {
    assert.equal(detectMessageType(TOTALS), 'event_statistics');
    assert.deepEqual(parseSosXml(TOTALS), {
      productId: 2, eventId: 'match:76234538', timestamp: 1794108109145, revision: 57, final: false, clock: { round: 2, matchTime: '01:29' },
      totals: { knockdowns: { home: 1, away: 0 }, significant_strikes_landed: { home: 42, away: 31 } },
      rounds: [{ number: 1, stats: { knockdowns: { home: 1, away: 0 } } }, { number: 2, stats: { knockdowns: { home: 0, away: 0 } } }],
    });
    const bare = parseSosXml('<event_statistics product="2" event_id="e" timestamp="1" revision="1" final="true"><totals><stat name="knockdowns" home="0" away="2"/></totals></event_statistics>') as EventStatisticsEvent;
    assert.deepEqual([bare.final, bare.clock, bare.totals, bare.rounds], [true, undefined, { knockdowns: { home: 0, away: 2 } }, []]);
  });
});

// A broker with a channel for each time one is opened, the first of them the odds'. `refused` queues close the channel they are asked for on.
function fakeBroker(refused: string[] = []) {
  const channels: ReturnType<typeof channelOf>[] = [];
  function channelOf(number: number) {
    const channel = Object.assign(new EventEmitter(), {
      bindings: [] as string[], consumed: [] as string[], acked: 0, closed: false, handler: null as ((msg: unknown) => void) | null,
      async assertQueue() { return { queue: `amq.gen-${number}` }; },
      async bindQueue(_queue: string, _exchange: string, pattern: string) { channel.bindings.push(pattern); },
      async consume(queue: string, handler: (msg: unknown) => void) {
        if (refused.includes(queue)) { channel.closed = true; channel.emit('error', new Error('NOT_FOUND')); throw new Error(`NOT_FOUND - no queue '${queue}'`); }
        channel.consumed.push(queue); channel.handler = handler; return { consumerTag: `tag-${number}` };
      },
      ack() { channel.acked += 1; },
      async cancel() {},
      async close() { channel.closed = true; },
      deliver(xml: string, routingKey: string) { channel.handler?.({ content: Buffer.from(xml), fields: { routingKey }, properties: { headers: {} } }); },
    });
    return channel;
  }
  const connection = Object.assign(new EventEmitter(), {
    async createChannel() { channels.push(channelOf(channels.length + 1)); return channels.at(-1)!; },
    async close() {},
  });
  return { channels, connection };
}

const flush = async () => { for (let i = 0; i < 8; i += 1) await new Promise<void>(resolve => setImmediate(resolve)); };
const NOW = Date.UTC(2026, 11, 7, 20, 0, 0);
const alive = (product: number, timestamp: number) => `<alive product="${product}" timestamp="${timestamp}" subscribed="1"/>`;

describe('a client that takes the stats', () => {
  beforeEach(() => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: NOW });
    for (const level of ['error', 'log', 'warn'] as const) mock.method(console, level, () => {});
  });
  afterEach(() => { mock.timers.reset(); mock.restoreAll(); });

  async function connected(options: Partial<SosClientConfig> = {}, ...brokers: ReturnType<typeof fakeBroker>[]) {
    const all = brokers.length ? brokers : [fakeBroker()];
    const left = [...all];
    mock.method(amqplib, 'connect', async () => left.shift()!.connection as never);
    const calls: string[] = [];
    mock.method(globalThis, 'fetch', async (url: string, init?: { method?: string }) => {
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      return new Response(JSON.stringify(url.includes('initiate_request') ? { requestId: 'req', estimatedMessages: 3 } : { status: 'completed' }), { status: 200 });
    });
    const client = new SosClient({ accessToken: 'key', amqpHost: 'amqp://broker', apiHost: 'https://api.example', sport: 'mma', stats: true, ...options });
    const errors: string[] = [];
    client.on('error', err => errors.push(err.message));
    await client.connect();
    await flush();
    return { client, brokers: all, calls, errors };
  }

  it('reads them from a queue and a channel of their own', async () => {
    const { client, brokers: [broker] } = await connected();
    const [odds, stats] = broker.channels;
    assert.deepEqual([odds.consumed, stats.consumed], [['amq.gen-1'], ['amq.gen-2']]);
    assert.deepEqual(stats.bindings, ['mma.stats.#', 'system.stats.alive.mma']);
    assert.deepEqual(stats.bindings, statsBindingPatterns('mma'));
    assert.ok(!odds.bindings.some(pattern => pattern.includes('stats')));

    const seen: (EventActionEvent | EventStatisticsEvent)[] = [];
    client.on('eventAction', event => seen.push(event));
    client.on('eventStatistics', event => seen.push(event));
    stats.deliver(ACTION, 'mma.stats.event_action.match:76234538');
    stats.deliver(TOTALS, 'mma.stats.event_statistics.match:76234538');
    assert.deepEqual(seen.map(event => 'sequence' in event ? event.sequence : event.revision), [214, 57]);
    assert.equal(stats.acked, 2);

    await client.disconnect();
    assert.equal(stats.closed, true);
  });

  it('reads them from the second durable queue when the first is the one it consumes', async () => {
    const { client, brokers: [broker] } = await connected({ queue: 'swa.sos.partner.3f9a1c2e' });
    assert.deepEqual(broker.channels.map(channel => channel.consumed), [['swa.sos.partner.3f9a1c2e'], ['swa.sos.partner.3f9a1c2e.stats']]);
    assert.deepEqual(broker.channels.map(channel => channel.bindings), [[], []]);
    await client.disconnect();
  });

  it('opens nothing for them unless it is asked to', async () => {
    const { client, brokers: [broker] } = await connected({ stats: undefined });
    assert.equal(broker.channels.length, 1);
    await assert.rejects(client.recoverEventStats('match:1'), /set `stats`/);
    await client.disconnect();
  });

  it('keeps the odds going for an account that has no such queue, and says why', async () => {
    const queue = 'swa.sos.partner.3f9a1c2e';
    const { client, brokers: [broker], errors } = await connected({ queue }, fakeBroker([`${queue}.stats`]));
    assert.deepEqual(errors, [`Actions and statistics are not available: NOT_FOUND - no queue '${queue}.stats'`]);
    assert.equal(broker.channels[0].closed, false);
    let heard = 0;
    client.on('alive', () => { heard += 1; });
    broker.channels[0].deliver(alive(1, NOW), 'system.live.alive.mma');
    assert.equal(heard, 1);
    await client.disconnect();
  });

  it('hears the two heartbeats apart: each queue\'s silence is recovered into that queue', async () => {
    const { client, brokers: [broker], calls } = await connected();
    const [odds, stats] = broker.channels;
    const heard: AliveEvent[] = [];
    client.on('alive', event => heard.push(event));
    const events: string[] = [];
    for (const name of ['recoveryStarted', 'recoveryCompleted', 'statsRecoveryStarted', 'statsRecoveryCompleted'] as const) client.on(name, () => events.push(name));
    stats.deliver(alive(2, NOW), 'system.stats.alive.mma');
    stats.deliver(alive(2, NOW), 'system.stats.alive.boxing');
    // The odds stay alive and the stats fall silent.
    for (let second = 10; second <= 40; second += 10) { mock.timers.tick(10_000); odds.deliver(alive(1, NOW + second * 1000), 'system.live.alive.mma'); await flush(); }
    mock.timers.tick(2_000);
    await flush();

    assert.deepEqual(heard.map(event => event.productId), [2, 1, 1, 1, 1], 'boxing\'s is not this feed\'s');
    const after = encodeURIComponent(new Date(NOW).toISOString());
    assert.deepEqual(calls, [
      `POST https://api.example/sos/mma/recovery/2/initiate_request?after=${after}&consumer_queue=amq.gen-2&sport=mma`,
      'GET https://api.example/sos/mma/recovery/2/status?request_id=req&sport=mma',
    ]);
    assert.deepEqual(events, ['statsRecoveryStarted', 'statsRecoveryCompleted'], 'nothing is said about the odds');
    await client.disconnect();
  });

  it('asks for both after a reconnect, the stats from their producer even when it was never heard', async () => {
    const { client, brokers: [first], calls } = await connected({}, fakeBroker(), fakeBroker());
    first.channels[0].deliver(alive(1, NOW), 'system.live.alive.mma');
    first.connection.emit('close');
    mock.timers.tick(5_000);
    await flush();
    mock.timers.tick(2_000);
    await flush();
    assert.deepEqual(calls.filter(call => call.startsWith('POST')).map(call => call.match(/recovery\/(\d)\/.*consumer_queue=([^&]+)/)!.slice(1)).sort(), [['1', 'amq.gen-1'], ['2', 'amq.gen-2']]);
    await client.disconnect();
  });

  it('asks for one event again, into the stats queue', async () => {
    const { client, calls } = await connected({ queue: 'swa.sos.partner.3f9a1c2e' });
    assert.equal(await client.recoverEventStats('match:76234538'), 'req');
    assert.deepEqual(calls, ['POST https://api.example/sos/mma/recovery/stats/events/match%3A76234538/initiate_request?consumer_queue=swa.sos.partner.3f9a1c2e.stats&sport=mma']);
    mock.method(globalThis, 'fetch', async () => new Response('{"error":"Stats recovery not permitted"}', { status: 403 }));
    await assert.rejects(client.recoverEventStats('match:76234538'), /SOS API 403/);
    await client.disconnect();
  });
});
