# @swa-voltron/sos-sdk

TypeScript client SDK for connecting to the SWA Unified Odds Feed. Consumes live odds via AMQP (RabbitMQ) with automatic recovery and XML deserialization.

Set `sport` to match the feed you are connecting to (tennis | tabletennis | volleyball | padel | mma | boxing, default mma). It picks the REST path, `/sos/{sport}`, and the heartbeat the client watches.

Each sport has its own broker, on its own port of the broker host:

| Sport | Port |
|---|---|
| tennis | 5671 |
| tabletennis | 5672 |
| volleyball | 5673 |
| padel | 5674 |
| mma | 5675 |
| boxing | 5676 |

Connect over AMQPS. Your broker login can read only your durable queue, `swa.sos.partner.{partnerId}`, so set `queue` to it. Run one client per sport.

## Installation

```bash
npm install @swa-voltron/sos-sdk
```

## Usage

```typescript
import { SosClient } from '@swa-voltron/sos-sdk';

// apiKey, amqpUsername and amqpPassword come back once, when your partner account is registered.
const client = new SosClient({
  accessToken: 'your-api-key',
  sport: 'tennis',
  amqpHost: 'amqps://<amqpUsername>:<amqpPassword>@<broker-host>:5671', // the tennis port
  apiHost: 'https://<api-host>',
  queue: 'swa.sos.partner.<partnerId>',
});

client.on('oddsChange', (event) => {
  console.log(`Odds update for ${event.eventId}:`);
  for (const market of event.markets) {
    console.log(`  Market ${market.id} (status=${market.status}):`);
    for (const outcome of market.outcomes) {
      console.log(`    ${outcome.id}: odds=${outcome.odds}, active=${outcome.active}`);
    }
  }
});

client.on('betSettlement', (event) => {
  console.log(`Settlement for ${event.eventId}:`);
  for (const market of event.markets) {
    for (const outcome of market.outcomes) {
      console.log(`  ${outcome.id}: ${outcome.result}`);
    }
  }
});

client.on('betStop', (event) => {
  console.log(`Bet stop for ${event.eventId}, groups: ${event.groups}`);
});

client.on('alive', (event) => {
  // Heartbeat : SDK handles recovery automatically
});

client.on('recoveryStarted', ({ estimatedMessages }) => {
  console.log(`Recovery started, ~${estimatedMessages} messages to replay`);
});

client.on('recoveryCompleted', () => {
  console.log('Recovery complete');
});

await client.connect();
```

## Upgrading

`apiBasePath` now defaults to `/sos/{sport}`, where each sport's partner routes are served, and `{sport}` in a path you set is replaced by `sport`. Against a server that still serves every sport under `/sos`, set `apiBasePath: '/sos'`. `padel` is a new `sport`.

### From 1.x

Version 2 changes what `getFixtures` returns. In 1.x it resolved to the response body, an untyped object with the fixtures under `events`; it now resolves to the `Fixture[]` itself, so `(await client.getFixtures()).events` becomes `await client.getFixtures()`. A bare date string is still accepted as the argument. `getFixture` and `getEventSummary` are new, and both resolve to `null` for an event the feed does not hold.

The default bindings also change. In 1.x the client bound `system.live.alive.#`, which on a broker shared across sports let another sport's heartbeat stand in for this feed's. It now binds `system.live.alive.{sport}`, plus `system.live.alive.-` for a server that has not yet moved to the per-sport key. If you pass your own `bindingPatterns`, make the same change; `defaultBindingPatterns(sport)` is exported to build on.

## API

### `SosClient`

#### Constructor

```typescript
new SosClient(config: SosClientConfig)
```

| Option | Type | Default | Description |
|---|---|---|---|
| `accessToken` | `string` | required | Partner API key |
| `amqpHost` | `string` | required | RabbitMQ connection URL |
| `apiHost` | `string` | required | SWA Odds Service (SOS) Server REST API URL |
| `apiBasePath` | `string` | `/sos/{sport}` | Path the REST API is mounted at behind `apiHost`. `{sport}` is replaced by `sport` |
| `bindingPatterns` | `string[]` | `['{sport}.live.#', 'system.live.alive.{sport}', 'system.live.alive.-']` | AMQP routing key patterns. Alive is bound per sport, because on a broker shared across sports `system.live.alive.#` lets another sport's heartbeat hide this feed's outage. `system.live.alive.-` is the key older servers publish on. Not applied when `queue` is set. |
| `queue` | `string` | none | Name of your durable partner queue, `swa.sos.partner.{partnerId}`; the token exchange, `POST {apiBasePath}/auth/token`, returns your `partnerId`. When set, the client consumes that queue by name and declares and binds nothing, because partner credentials can neither declare a named queue nor change its bindings; the server has already bound it. Required on a sport's own broker, which refuses any other queue: left unset there, `error` fires with a 403 that names this option. Only `sport`'s heartbeat counts, and recovery covers `sport` alone. Left unset, the client declares an exclusive auto-delete queue for each connection. |
| `stats` | `boolean` | `false` | Also take the actions and statistics of the sport, from a queue of their own. See [Actions and statistics](#actions-and-statistics) |
| `aliveTimeoutMs` | `number` | `30000` | Alive timeout before triggering recovery |
| `autoRecover` | `boolean` | `true` | Automatically recover on reconnect |

#### Methods

- `connect()` : connect to the feed
- `disconnect()` : disconnect
- `getMarketDescriptions()` : fetch market definitions from the API
- `getFixtures(filters?)`: every fixture the feed holds for the client's sport, as `Fixture[]`. Filters are `date` (YYYY-MM-DD), `status` and `isLiveOdds`. A bare date string is still accepted.
- `getFixture(eventId)`: one fixture, or `null` when the feed does not hold it.
- `getEventSummary(eventId)`: the fixture with its result and settlement state, or `null`.
- `getProbabilities(eventId, options?)`: the event's current prices over HTTP, as `Probabilities`: every market, or one market with `marketId`, or one line of it with `marketId` and `specifiers` (written as on `oddsChange`, for example `total=2.5|roundnr=1`). `product: 'prematch'` reads the pre-match book; the default is the live one. `null` when the feed holds no odds for the event.
- `recoverEvent(eventId, options?)`: asks the server to resend the event's current prices into the queue this client reads, where they arrive as `oddsChange`. Resolves to the accepted request, `EventRecoveryRequest`, with its `requestId`, `queue` and `estimatedMessages`.
- `recoverStatefulMessages(eventId, options?)`: the same for the event's settlements, rollbacks, bet stops and cancellations.
- `getEventRecoveryStatus(eventId, requestId, options?)`: where that replay has got to, as `EventRecoveryStatus`, or `null` for a request the server does not know.
- `recoverEventStats(eventId)`: with `stats` on, every action of one event again and its current statistics. Resolves to the request id that the closing `snapshotComplete` carries.

#### Events

| Event | Payload | Description |
|---|---|---|
| `oddsChange` | `OddsChangeEvent` | Odds update |
| `betSettlement` | `BetSettlementEvent` | Market settlement |
| `betStop` | `BetStopEvent` | Market suspension |
| `betCancel` | `BetCancelEvent` | Settlement reversed |
| `fixtureChange` | `FixtureChangeEvent` | Fixture added or changed |
| `snapshotComplete` | `SnapshotCompleteEvent` | End of a recovery replay |
| `alive` | `AliveEvent` | Heartbeat of this sport's producer. `productId` is 1 for the live odds, 3 for the pre-match ones and, with `stats` on, 2 for the actions and statistics |
| `eventAction` | `EventActionEvent` | With `stats` on: something happened in the event, or an action sent before has changed |
| `eventStatistics` | `EventStatisticsEvent` | With `stats` on: the totals of the event so far |
| `connected` | `void` | AMQP connected |
| `disconnected` | `void` | AMQP disconnected |
| `recoveryStarted` | `{ estimatedMessages }` | Recovery initiated |
| `recoveryCompleted` | `void` | Recovery finished |
| `statsRecoveryStarted`, `statsRecoveryCompleted` | as above | The same for the stats queue, which recovers on its own |
| `error` | `Error` | Error occurred |

Beyond ids, timestamps, markets and outcomes, the events carry these fields. Each is `undefined` when the message does not have it.

| Event | Field | Description |
|---|---|---|
| `oddsChange` | `sportEventStatus.homeScore`, `sportEventStatus.awayScore` | Score of each competitor; the feed sends `0` where the sport keeps none |
| `oddsChange` | `sportEventStatus.clock.remainingTime` | Time left in the current period, as `m:ss` |
| `oddsChange` | `sportEventStatus.clock.stopped` | `true` while the clock is not running, `false` while it runs |
| `betStop` | `marketStatus` | Status applied to the stopped markets: `0`, deactivated |
| `betCancel` | `markets[].specifiers` | The cancelled line, written as on `oddsChange` and `betSettlement`, so it can be matched to its market |

## Actions and statistics

MMA and boxing also come with what happens in the fight and the numbers it adds up to, for the accounts they are granted to. Set `stats` to take them:

```typescript
const client = new SosClient({ accessToken, amqpHost, apiHost, sport: 'mma', stats: true });

const actions = new Map<string, EventAction>();
client.on('eventAction', ({ eventId, sequence, action }) => {
  if (action.change === 'deleted') actions.delete(action.id);
  else actions.set(action.id, action);
});

client.on('eventStatistics', ({ eventId, totals, rounds, final }) => {
  console.log(eventId, totals.significant_strikes_landed, final ? 'final' : 'so far');
});
```

They are delivered as the odds are, but from a queue of their own, so a flurry of strikes never holds up a price. With `queue` set it is your second durable queue, `{queue}.stats`, on the same sport broker; otherwise the client declares a second exclusive one. An account without them gets an `error` that says so, and its odds go on.

- **`eventAction`** is one action: a strike or a punch, a knockdown, a takedown, the bell, the end of the fight and how it ended. Keep actions by `action.id` and apply `action.change`: `new`, `correction` (the action with this id now reads like this) or `deleted` (it no longer counts). Applied that way, a message that comes a second time changes nothing. `sequence` counts the actions of an event from 1 without a gap; if a number is missing, `recoverEventStats(eventId)` asks for the event again.
- **`eventStatistics`** is the totals of the event so far, whole and by round. Each replaces the one before it, and `final` is true once the provider has confirmed the numbers after the fight. Take totals from here and not from adding up the actions: they are the provider's own count.

The stats have a heartbeat and a recovery of their own. A client that falls behind on one queue does not replay the other.

## Recovery

With `autoRecover` on, the client asks the server to replay what it missed in two cases: when no alive has arrived for `aliveTimeoutMs`, and when the connection comes back after a drop. The first connect asks for nothing. A replay starts from the last alive heard before the gap, using the feed's own timestamp on that alive, and is requested once for each producer the client has heard from. The request names the queue the connection consumes from as `consumer_queue`. If a recovery fails, its starting point is kept and it is tried again after `aliveTimeoutMs`, so alives arriving in the meantime cannot shrink what is replayed. A producer the service refuses with a 403 that names its reason is the exception, as it does the pre-match producer for an account entitled to in-play alone: that answer is final, so it is reported once on `error`, naming the producer and the server's reason, the other producers are still replayed, and the refused one is not asked for again until the client is restarted. A 403 with no reason in its body is a gateway's, as for an address that is not on the allow-list, and is retried like any other failure. `recoveryStarted` and `recoveryCompleted` fire once for the whole recovery, and `estimatedMessages` counts every producer replayed; neither fires when the server refuses every producer.

With `queue` set, `consumer_queue` is your durable queue and the replay is delivered into it. That queue also holds what is published while no client is connected, for up to 72 hours, and delivers it on the next connect, so expect the replay that follows a reconnect to repeat messages already read from the queue. On a sport's own broker the queue carries that sport alone. On a broker shared by several sports it carries every sport on your account; the client then reads only `sport`'s heartbeat, neither counting nor emitting another sport's, so a sport that stays alive cannot hide this feed's silence, and a replay is requested for `sport` alone. Run one client per durable queue: clients that share a queue split its messages between them.

### One event

`recoverEvent` and `recoverStatefulMessages` replay one event when asked, apart from the automatic recovery above: they fire neither `recoveryStarted` nor `recoveryCompleted`, and the replayed messages arrive as the usual events. The replay goes into the queue the connection consumes from, or into your durable queue when `queue` is set. Asked before `connect()` without `queue`, the request names no queue and the server delivers into your durable partner queue. `product: 'prematch'` replays the pre-match book, and `getEventRecoveryStatus` then needs the same `product`. An HTTP-only account has no queue to replay into, and the server refuses the request with a 403; read `getProbabilities` instead. A refusal or failure rejects with an `Error` naming the status, the url and the server's reason when it gives one.

## Types

All types are exported from the package:

```typescript
import type {
  OddsChangeEvent,
  BetSettlementEvent,
  BetStopEvent,
  AliveEvent,
  Market,
  Outcome,
  SettlementMarket,
  SettlementOutcome,
  SportEventStatus,
  Probabilities,
  EventRecoveryRequest,
  EventRecoveryStatus,
} from '@swa-voltron/sos-sdk';
```

### Shared SOS deployment

Use the AMQP credentials and vhost assigned to your client; routing keys and the
SDK's anonymous exclusive queue behaviour are unchanged. A shared SOS server can
serve multiple sports. Catalogue and recovery reads include this client's configured
`sport`, including recovery status polling. One `SosClient` still consumes one sport;
HTTP client ownership comes from its API credential, not a client query parameter.
