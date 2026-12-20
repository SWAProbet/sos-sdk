import { EventEmitter } from 'events';
import { AmqpConnection } from './amqp/connection';
import { AmqpConsumer } from './amqp/consumer';
import { RecoveryManager, STATS_PRODUCER_ID } from './recovery/recoveryManager';
import { parseSosXml, detectMessageType } from './xml/parser';
import {
  EventRecoveryKind,
  EventRecoveryOptions,
  EventRecoveryRequest,
  EventRecoveryStatus,
  EventSummary,
  Fixture,
  FixtureFilters,
  Probabilities,
  ProbabilitiesOptions,
  SosClientConfig,
  SosProduct,
  SosSport,
  SosEventMap,
  OddsChangeEvent,
  BetSettlementEvent,
  BetStopEvent,
  BetCancelEvent,
  FixtureChangeEvent,
  SnapshotCompleteEvent,
  AliveEvent,
  EventActionEvent,
  EventStatisticsEvent,
} from './types';

const DEFAULT_SPORT: SosSport = 'mma';
// Each sport's partner routes are served under its own path.
const DEFAULT_API_BASE_PATH = '/sos/{sport}';

export function apiBasePathFor(apiBasePath: string, sport: SosSport): string {
  return apiBasePath.replace(/\{sport\}/g, sport);
}

// Alive is published per sport, on system.live.alive.{sport}.
const ALIVE_KEY_PREFIX = 'system.live.alive.';

// What servers published alive on before it was per sport; bound so an older server still
// reads as alive. Nothing is published on it once every server carries the per-sport key.
const LEGACY_ALIVE_KEY = `${ALIVE_KEY_PREFIX}-`;

// One feed carries one sport, so bind that sport and its own heartbeat, never every sport's.
export function defaultBindingPatterns(sport: SosSport): string[] {
  return [`${sport}.live.#`, `${ALIVE_KEY_PREFIX}${sport}`, LEGACY_ALIVE_KEY];
}

// The actions and statistics have a heartbeat of their own, so that their silence and the odds' are told apart.
const STATS_ALIVE_KEY_PREFIX = 'system.stats.alive.';

// The actions and statistics of one sport, and their heartbeat.
export function statsBindingPatterns(sport: SosSport): string[] {
  return [`${sport}.stats.#`, `${STATS_ALIVE_KEY_PREFIX}${sport}`];
}

// The sport a heartbeat vouches for, read from its routing key. Undefined where the key names
// none, as the legacy key does, so that such a heartbeat still counts for every sport.
function aliveSport(routingKey: string): string | undefined {
  const prefix = [ALIVE_KEY_PREFIX, STATS_ALIVE_KEY_PREFIX].find(candidate => routingKey.startsWith(candidate));
  if (!prefix) return undefined;
  const sport = routingKey.slice(prefix.length);
  return sport && sport !== '-' ? sport : undefined;
}

// The book a per-event request reads or replays; anything but the two names is refused before asking.
function productOf(product: SosProduct | undefined): SosProduct {
  if (product === undefined) return 'live';
  if (product === 'live' || product === 'prematch') return product;
  throw new Error(`product is live or prematch, not ${String(product)}`);
}

// Every option with its default filled in, except the durable queue, which has none.
type ResolvedConfig = Required<Omit<SosClientConfig, 'queue'>> & Pick<SosClientConfig, 'queue'>;

export class SosClient extends EventEmitter {
  private amqpConnection: AmqpConnection;
  private consumer: AmqpConsumer;
  private recoveryManager: RecoveryManager;
  // The queue of the actions and statistics, with a recovery of its own; null for a client that does not take them.
  private stats: { consumer: AmqpConsumer; recovery: RecoveryManager; hasConnected: boolean } | null = null;
  private config: ResolvedConfig;
  private hasConnected = false;

  constructor(userConfig: SosClientConfig) {
    super();

    this.config = {
      accessToken: userConfig.accessToken,
      amqpHost: userConfig.amqpHost,
      apiHost: userConfig.apiHost,
      apiBasePath: apiBasePathFor(userConfig.apiBasePath ?? DEFAULT_API_BASE_PATH, userConfig.sport ?? DEFAULT_SPORT),
      sport: userConfig.sport ?? DEFAULT_SPORT,
      bindingPatterns:
        userConfig.bindingPatterns || defaultBindingPatterns(userConfig.sport ?? DEFAULT_SPORT),
      aliveTimeoutMs: userConfig.aliveTimeoutMs ?? 30000,
      autoRecover: userConfig.autoRecover ?? true,
      // An empty name, as an unset environment variable gives, means no durable queue.
      queue: userConfig.queue || undefined,
      stats: userConfig.stats ?? false,
    };

    this.amqpConnection = new AmqpConnection(this.config.amqpHost);
    this.consumer = new AmqpConsumer(
      this.amqpConnection,
      'swa.sos',
      this.config.bindingPatterns,
      this.config.queue,
    );
    this.recoveryManager = new RecoveryManager(
      this.config.apiHost,
      this.config.accessToken,
      this.config.aliveTimeoutMs,
      this.config.autoRecover,
      this.config.apiBasePath,
      this.config.sport,
    );
    if (this.config.stats) {
      this.stats = {
        consumer: new AmqpConsumer(this.amqpConnection, 'swa.sos', statsBindingPatterns(this.config.sport),
          this.config.queue && `${this.config.queue}.stats`, true),
        recovery: new RecoveryManager(this.config.apiHost, this.config.accessToken, this.config.aliveTimeoutMs,
          this.config.autoRecover, this.config.apiBasePath, this.config.sport, STATS_PRODUCER_ID),
        hasConnected: false,
      };
    }

    this.wireEvents();
  }

  /**
   * Connect to the SWA UOF feed.
   */
  async connect(): Promise<void> {
    await this.amqpConnection.connect();
  }

  /**
   * Disconnect from the feed.
   */
  async disconnect(): Promise<void> {
    this.recoveryManager.stopMonitoring();
    this.stats?.recovery.stopMonitoring();
    await this.stats?.consumer.stop();
    await this.consumer.stop();
    await this.amqpConnection.disconnect();
  }

  /**
   * Type-safe event listener.
   */
  on<K extends keyof SosEventMap>(
    event: K,
    listener: (data: SosEventMap[K]) => void,
  ): this {
    return super.on(event, listener);
  }

  emit<K extends keyof SosEventMap>(event: K, data?: SosEventMap[K]): boolean {
    return super.emit(event, data);
  }

  /**
   * Fetch market descriptions from the API (convenience method).
   */
  async getMarketDescriptions(): Promise<any> {
    const response = await fetch(
      `${this.apiRoot()}/v1/descriptions/markets/json?sport=${encodeURIComponent(this.config.sport)}`,
      { headers: { 'X-API-Key': this.config.accessToken } },
    );
    return response.json();
  }

  /**
   * Every fixture the feed holds for this sport, filtered by date, status and whether
   * the feed will price it. A bare date string is still accepted, as before.
   */
  async getFixtures(filters: FixtureFilters | string = {}): Promise<Fixture[]> {
    const query = typeof filters === 'string' ? { date: filters } : filters;
    const params = new URLSearchParams();
    if (query.date) params.set('date', query.date);
    if (query.status) params.set('status', query.status);
    if (query.isLiveOdds !== undefined) params.set('is_liveodds', String(query.isLiveOdds));
    const suffix = params.size > 0 ? `?${params.toString()}` : '';
    const body = await this.getJson<{ events: Fixture[] }>(`${this.fixturesPath()}/json${suffix}`);
    return body?.events ?? [];
  }

  /**
   * One fixture by its event id, or null when the feed does not hold it.
   */
  async getFixture(eventId: string): Promise<Fixture | null> {
    return this.getJson<Fixture>(`${this.fixturesPath()}/${encodeURIComponent(eventId)}`);
  }

  /**
   * The fixture plus its result and settlement state, or null when the feed does not hold it.
   */
  async getEventSummary(eventId: string): Promise<EventSummary | null> {
    return this.getJson<EventSummary>(`${this.fixturesPath()}/${encodeURIComponent(eventId)}/summary/json`);
  }

  /**
   * Asks for every action of one event again, in order, and its current statistics: for a client that
   * finds a number missing from an event's `sequence`, or that starts in the middle of a fight. They are
   * delivered into the stats queue, then a `snapshotComplete` whose `requestId` is the one returned.
   */
  async recoverEventStats(eventId: string): Promise<string> {
    const queue = this.stats?.consumer.queue;
    if (!queue) throw new Error('The stats queue is not being consumed: set `stats` and connect first');
    const params = new URLSearchParams({ consumer_queue: queue, sport: this.config.sport });
    const url = `${this.apiRoot()}/recovery/stats/events/${encodeURIComponent(eventId)}/initiate_request?${params}`;
    const response = await fetch(url, { method: 'POST', headers: { 'X-API-Key': this.config.accessToken } });
    if (!response.ok) throw new Error(`SOS API ${response.status} for ${url}`);
    return ((await response.json()) as { requestId: string }).requestId;
  }

  /**
   * The current prices of one event, read over HTTP rather than the queue: every market, or one
   * market, or one line of it. Null when the feed holds no odds for the event.
   */
  async getProbabilities(eventId: string, options: ProbabilitiesOptions = {}): Promise<Probabilities | null> {
    const product = productOf(options.product);
    const hasMarket = options.marketId !== undefined && options.marketId !== '';
    if (options.specifiers && !hasMarket) {
      throw new Error('getProbabilities: specifiers need a marketId');
    }
    const parts = [eventId, ...(hasMarket ? [String(options.marketId)] : []), ...(options.specifiers ? [options.specifiers] : [])];
    const path = parts.map(part => encodeURIComponent(part)).join('/');
    return this.getJson<Probabilities>(`${this.apiRoot()}/v1/probabilities/${path}/json${this.eventQuery({ product: product === 'prematch' ? product : undefined })}`);
  }

  /**
   * Asks the server to resend one event's current prices into the queue this client reads, where
   * they arrive as `oddsChange`. Resolves once the server has accepted the request.
   */
  async recoverEvent(eventId: string, options: EventRecoveryOptions = {}): Promise<EventRecoveryRequest> {
    return this.requestEventRecovery('odds', eventId, options);
  }

  /**
   * Asks the server to resend one event's settlements, rollbacks, bet stops and cancellations into
   * the queue this client reads. Resolves once the server has accepted the request.
   */
  async recoverStatefulMessages(eventId: string, options: EventRecoveryOptions = {}): Promise<EventRecoveryRequest> {
    return this.requestEventRecovery('stateful_messages', eventId, options);
  }

  /**
   * Where a replay of one event has got to, or null when the server does not know the request.
   * Name the same `product` the replay was asked for.
   */
  async getEventRecoveryStatus(eventId: string, requestId: string, options: EventRecoveryOptions = {}): Promise<EventRecoveryStatus | null> {
    const root = this.recoveryRoot(productOf(options.product));
    return this.getJson<EventRecoveryStatus>(`${root}/events/${encodeURIComponent(eventId)}/status${this.eventQuery({ request_id: requestId })}`);
  }

  private async requestEventRecovery(kind: EventRecoveryKind, eventId: string, options: EventRecoveryOptions): Promise<EventRecoveryRequest> {
    const root = this.recoveryRoot(productOf(options.product));
    const url = `${root}/${kind}/events/${encodeURIComponent(eventId)}/initiate_request${this.eventQuery({ consumer_queue: this.replayQueue() })}`;
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'X-API-Key': this.config.accessToken, 'Content-Type': 'application/json' },
    });
    if (!response.ok) throw await this.failure(response, url);
    return (await response.json()) as EventRecoveryRequest;
  }

  // The live book replays from /recovery, the pre-match one from /pre/recovery.
  private recoveryRoot(product: SosProduct): string {
    return `${this.apiRoot()}${product === 'prematch' ? '/pre/recovery' : '/recovery'}`;
  }

  // Where a replay is delivered: the queue this connection consumes, else the configured durable
  // queue. With neither, none is named and the server delivers into the partner's durable queue.
  private replayQueue(): string | undefined {
    return this.consumer.queue ?? this.config.queue;
  }

  // Every per-event request names the client's sport: a shared server picks the sport's feed by it.
  private eventQuery(params: Record<string, string | undefined>): string {
    const search = new URLSearchParams({ sport: this.config.sport });
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) search.set(key, value);
    }
    return `?${search.toString()}`;
  }

  private fixturesPath(): string {
    return `${this.apiRoot()}/v1/sports/${this.config.sport}/events`;
  }

  private apiRoot(): string {
    return `${this.config.apiHost}${this.config.apiBasePath}`;
  }

  // A 404 is an answer (nothing held), any other failure is an error.
  private async getJson<T>(url: string): Promise<T | null> {
    const response = await fetch(url, { headers: { 'X-API-Key': this.config.accessToken } });
    if (response.status === 404) return null;
    if (!response.ok) throw await this.failure(response, url);
    return (await response.json()) as T;
  }

  // The status and the url, then the server's own reason where its body names one.
  private async failure(response: Response, url: string): Promise<Error> {
    const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
    const reason = typeof body?.error === 'string' && body.error !== '' ? `: ${body.error}` : '';
    return new Error(`SOS API ${response.status} for ${url}${reason}`);
  }

  private wireEvents(): void {
    // AMQP connection lifecycle
    this.amqpConnection.on('connected', async () => {
      console.log('[SosSDK] AMQP connected');
      try {
        await this.consumer.start();
        this.recoveryManager.setConsumerQueue(this.consumer.queue);
        this.recoveryManager.startMonitoring();
        const isReconnect = this.hasConnected;
        this.hasConnected = true;
        this.emit('connected');
        // The first connect has nothing to replay; every later one has the outage.
        if (isReconnect) void this.recoveryManager.onReconnect();
      } catch (err: any) {
        console.error('[SosSDK] Failed to start consumer:', err);
        this.emit('error', withQueueHint(err, this.config.queue));
      }
      await this.startStats();
    });

    this.amqpConnection.on('disconnected', () => {
      console.log('[SosSDK] AMQP disconnected');
      this.recoveryManager.stopMonitoring();
      this.stats?.recovery.stopMonitoring();
      this.emit('disconnected');
    });

    // AMQP message handling
    this.consumer.on('message', ({ xml, routingKey }: { xml: string; routingKey: string }) => {
      this.handleMessage(xml, routingKey);
    });

    this.stats?.consumer.on('message', ({ xml, routingKey }: { xml: string; routingKey: string }) => {
      this.handleMessage(xml, routingKey, this.stats!.recovery);
    });
    this.stats?.recovery.on('recoveryStarted', data => this.emit('statsRecoveryStarted', data));
    this.stats?.recovery.on('recoveryCompleted', () => this.emit('statsRecoveryCompleted'));
    this.stats?.recovery.on('error', err => this.emit('error', err));

    // Recovery events
    this.recoveryManager.on('recoveryStarted', (data) => {
      this.emit('recoveryStarted', data);
    });

    this.recoveryManager.on('recoveryCompleted', () => {
      this.emit('recoveryCompleted');
    });

    this.recoveryManager.on('error', (err) => {
      this.emit('error', err);
    });
  }

  // After the odds and apart from them: an account without the stats has no such queue, and its odds go on.
  private async startStats(): Promise<void> {
    if (!this.stats) return;
    const { consumer, recovery, hasConnected } = this.stats;
    try {
      await consumer.start();
      recovery.setConsumerQueue(consumer.queue);
      recovery.startMonitoring();
      this.stats.hasConnected = true;
      if (hasConnected) void recovery.onReconnect();
    } catch (err: any) {
      console.error('[SosSDK] Failed to start the stats consumer:', err);
      this.emit('error', new Error(`Actions and statistics are not available: ${err.message}`));
    }
  }

  private handleMessage(xml: string, routingKey: string, recovery: RecoveryManager = this.recoveryManager): void {
    try {
      const msgType = detectMessageType(xml);
      const parsed = parseSosXml(xml);
      if (!parsed) return;

      switch (msgType) {
        case 'odds_change':
          this.emit('oddsChange', parsed as OddsChangeEvent);
          break;
        case 'bet_settlement':
          this.emit('betSettlement', parsed as BetSettlementEvent);
          break;
        case 'bet_stop':
          this.emit('betStop', parsed as BetStopEvent);
          break;
        case 'bet_cancel':
          this.emit('betCancel', parsed as BetCancelEvent);
          break;
        case 'fixture_change':
          this.emit('fixtureChange', parsed as FixtureChangeEvent);
          break;
        case 'snapshot_complete':
          this.emit('snapshotComplete', parsed as SnapshotCompleteEvent);
          break;
        case 'alive': {
          // A durable partner queue bound to several sports carries each one's heartbeat, and
          // another sport's says nothing about this feed: counted, it would hide this feed's
          // silence from recovery; emitted, it could not be told from this feed's own.
          const sport = aliveSport(routingKey);
          if (sport === undefined || sport === this.config.sport) {
            recovery.onAlive(parsed as AliveEvent);
            this.emit('alive', parsed as AliveEvent);
          }
          break;
        }
        case 'event_action':
          this.emit('eventAction', parsed as EventActionEvent);
          break;
        case 'event_statistics':
          this.emit('eventStatistics', parsed as EventStatisticsEvent);
          break;
      }
    } catch (err: any) {
      console.error('[SosSDK] Failed to parse message:', err.message);
    }
  }
}

// A sport's own broker lets a partner login read only its durable queue, so declaring a queue of
// the connection's own is refused with a 403. Say which option fixes it.
function withQueueHint(err: any, queue: string | undefined): any {
  if (queue || err?.code !== 403) return err;
  const hinted = new Error(
    `${err.message} The broker refused a queue of this connection's own: set \`queue\` to your durable partner queue, swa.sos.partner.{partnerId}.`,
  );
  (hinted as any).code = err.code;
  (hinted as any).cause = err;
  return hinted;
}
