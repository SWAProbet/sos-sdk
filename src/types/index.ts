// Parsed UOF message types exposed to SDK consumers

export interface OddsChangeEvent {
  productId: number;
  eventId: string;
  timestamp: number;
  sportEventStatus: SportEventStatus;
  markets: Market[];
}

export interface SportEventStatus {
  status: number;
  matchStatus: number;
  reporting: number;
  /** Score of the first competitor; the feed sends 0 where the sport keeps none. */
  homeScore?: number;
  /** Score of the second competitor; the feed sends 0 where the sport keeps none. */
  awayScore?: number;
  clock?: {
    matchTime?: string;
    /** Time left in the current period, as m:ss. */
    remainingTime?: string;
    /** True while the clock is not running, for example between periods. */
    stopped?: boolean;
    round?: number;
  };
  statistics?: CompetitorStats[];
}

export interface CompetitorStats {
  id: string;
  [key: string]: any;
}

export interface Market {
  id: number;
  specifiers?: string;
  status: number;
  outcomes: Outcome[];
}

export interface Outcome {
  id: string;
  odds?: number;
  active: boolean;
  probabilities?: number;
}

export interface BetSettlementEvent {
  productId: number;
  eventId: string;
  timestamp: number;
  certainty: number;
  markets: SettlementMarket[];
}

export interface SettlementMarket {
  id: number;
  specifiers?: string;
  voidReason?: string;
  outcomes: SettlementOutcome[];
}

export interface SettlementOutcome {
  id: string;
  result: 'won' | 'lost' | 'void' | 'undecided';
  voidFactor?: number;
  deadHeatFactor?: number;
}

export interface BetStopEvent {
  productId: number;
  eventId: string;
  timestamp: number;
  groups: string;
  /** Status applied to the stopped markets, in the codes a market's status uses: 0 is deactivated. */
  marketStatus?: number;
}

/** The sides of an event: home is its first competitor, as in the fixture and the odds. */
export type Side = 'home' | 'away';

/**
 * One thing that happened in an event, or a change to one sent before. Keep actions by `action.id` and
 * apply what `action.change` says, and a message that comes again (after a recovery) changes nothing.
 */
export interface EventActionEvent {
  productId: number;
  eventId: string;
  timestamp: number;
  /** Counts the actions of this event from 1 without a gap. A number that is missing was not delivered: see `recoverEventStats`. */
  sequence: number;
  action: EventAction;
}

export interface EventAction {
  /** Names the action. A correction and a deletion carry the id of the action they change. */
  id: string;
  /** `new`, `correction` (the action with this id now reads like this) or `deleted` (it no longer counts). */
  change: 'new' | 'correction' | 'deleted';
  /**
   * What happened: `strike`, `takedown_attempt`, `takedown`, `submission_attempt`, `reversal`, `stand_up` and `position` in MMA,
   * `punch` in boxing, and `knockdown`, `round_start`, `round_end`, `pause` and `fight_end` in both. New types can be added.
   */
  type: string;
  /** Who did it; absent where neither competitor did, as at the bell. */
  competitor?: Side;
  round?: number;
  /** Time gone in the round, as mm:ss, as on an odds change. */
  matchTime?: string;
  /** Whether a strike or a punch landed. */
  outcome?: 'landed' | 'missed';
  /** `head`, `body` or `leg`. */
  target?: string;
  /** `jab` or `power` for a punch; `punch` or `kick` for a strike, where the provider says which. */
  technique?: string;
  /** MMA: whether the strike counts as a significant one. */
  significant?: boolean;
  /** MMA: where the fighters were: `distance`, `clinch`, `ground`, `guard`, `half_guard`, `side_control`, `back_control` or `mount`. */
  position?: string;
  /** `fight_end`: `ko`, `submission`, `decision`, `disqualification`, `draw` or `no_contest`. */
  method?: string;
  /** `fight_end`: absent after a draw or a no contest. */
  winner?: Side;
}

/** The totals of an event so far, whole and by round. Each replaces the one before it. */
export interface EventStatisticsEvent {
  productId: number;
  eventId: string;
  timestamp: number;
  /** Grows with every message of the event: of two, the higher is the later one. */
  revision: number;
  /** True once the provider has confirmed the numbers after the event. */
  final: boolean;
  clock?: { round?: number; matchTime?: string };
  totals: Statistics;
  rounds: Array<{ number: number; stats: Statistics }>;
}

/** Each statistic by its name (`knockdowns`, `significant_strikes_landed`, `punches_thrown`). New names can be added. */
export type Statistics = Record<string, { home: number; away: number }>;

/**
 * This sport's producer heartbeat. Another sport's, as a queue bound to several sports carries, is not emitted.
 * Product 1 is the live odds, 3 the pre-match ones and 2, for a client with `stats` on, the actions and statistics.
 */
export interface AliveEvent {
  productId: number;
  timestamp: number;
  subscribed: boolean;
}

export type SosSport = 'tennis' | 'tabletennis' | 'volleyball' | 'padel' | 'mma' | 'boxing';

export interface SosClientConfig {
  accessToken: string;
  amqpHost: string;
  apiHost: string;
  /**
   * Path the REST API is mounted at behind apiHost. `{sport}` in it is replaced by `sport`.
   * Default: /sos/{sport}, where each sport's partner routes are served.
   */
  apiBasePath?: string;
  /** Sport this feed carries. Drives binding patterns and the fixtures path. Default: mma. */
  sport?: SosSport;
  /**
   * Binding patterns for the AMQP queue. Defaults to the sport's live messages + alive.
   * Not applied when `queue` is set: the server binds that queue.
   */
  bindingPatterns?: string[];
  /**
   * Name of your durable partner queue, `swa.sos.partner.{partnerId}`. When set, the client
   * consumes that queue by name and declares and binds nothing: partner credentials can neither
   * declare a named queue nor change its bindings. Required on a sport's own broker, where a
   * partner login can read only this queue. Only `sport`'s heartbeat counts as this feed's, and
   * recovery covers `sport` alone. Default: an exclusive auto-delete queue per connection.
   */
  queue?: string;
  /**
   * Also take the actions and statistics of the sport (`eventAction`, `eventStatistics`): MMA and boxing have them, for the
   * accounts they are granted to. They are on a queue of their own, so they never hold up the odds: with `queue` set it is
   * your second durable queue, `{queue}.stats`, and otherwise an exclusive one per connection. Default: false.
   */
  stats?: boolean;
  /** How long (ms) before missing alive triggers recovery. Default: 30000. */
  aliveTimeoutMs?: number;
  /** Auto-recover on reconnect. Default: true. */
  autoRecover?: boolean;
}

export interface FixtureChangeEvent {
  productId: number;
  eventId: string;
  timestamp: number;
  /** Epoch millis of the scheduled start, when the feed knows it. */
  startTime?: number;
}

export interface BetCancelEvent {
  productId: number;
  eventId: string;
  timestamp: number;
  startTime?: number;
  endTime?: number;
  /** `specifiers` picks out the cancelled line, in the same form as on odds_change and bet_settlement. */
  markets: Array<{ id: number; specifiers?: string; voidReason?: string | number }>;
}

export interface SnapshotCompleteEvent {
  productId: number;
  requestId: string;
  timestamp: number;
}

export type SosEventMap = {
  oddsChange: OddsChangeEvent;
  betSettlement: BetSettlementEvent;
  betStop: BetStopEvent;
  betCancel: BetCancelEvent;
  fixtureChange: FixtureChangeEvent;
  snapshotComplete: SnapshotCompleteEvent;
  alive: AliveEvent;
  eventAction: EventActionEvent;
  eventStatistics: EventStatisticsEvent;
  connected: void;
  disconnected: void;
  recoveryStarted: { estimatedMessages: number };
  recoveryCompleted: void;
  statsRecoveryStarted: { estimatedMessages: number };
  statsRecoveryCompleted: void;
  error: Error;
};

// --- Fixtures, as /v1/sports/{sport}/events/json answers them ---

export type FixtureStatus = 'SCHEDULED' | 'IN_PROGRESS' | 'FINISHED' | 'CANCELLED';

export type CompetitorGender = 'female' | 'male';

export interface SportUrn {
  id: string;
  name: string;
}

export interface FixtureCompetitor {
  id: string;
  name: string;
  qualifier: 'home' | 'away';
  /** As SWA holds it; absent where the feed has no value. */
  gender?: CompetitorGender;
}

export interface FixtureCard {
  id: string;
  name: string | null;
}

export interface Fixture {
  /** The event id the feed publishes on odds_change and bet_settlement. */
  eventId: string;
  /** SWA's own identifier. Provisional: derived from eventId until SWA assigns it, so stable but not yet authoritative. */
  sosId: string;
  imgFightId: string | null;
  name: string;
  /** ISO 8601, or null while the feed holds no start time. */
  scheduledTime: string | null;
  status: FixtureStatus;
  competitors: FixtureCompetitor[];
  sport: SportUrn;
  card: FixtureCard | null;
  tournament: SportUrn | null;
  weightClass: string | null;
  plannedRounds: number | null;
  isLiveOdds: boolean;
  updatedAt: string;
}

export interface FixtureFilters {
  /** YYYY-MM-DD, a UTC calendar day. */
  date?: string;
  status?: FixtureStatus;
  isLiveOdds?: boolean;
}

export interface EventSummaryOutcome {
  id: string;
  /** As the feed sent it: 1 won, 0 lost, -1 void. */
  result: string;
  voidFactor?: number;
  deadHeatFactor?: number;
}

export interface EventSummaryMarket {
  id: string;
  specifiers?: string;
  voidReason?: string;
  outcomes: EventSummaryOutcome[];
}

export interface EventSummary {
  fixture: Fixture;
  settled: boolean;
  betStopped: boolean;
  markets: EventSummaryMarket[];
  lastSettlementAt: string | null;
  generatedAt: string;
}

// --- One event over HTTP: its current prices, and a replay of its messages ---

/** An event has two books: the live one and the pre-match one. */
export type SosProduct = 'live' | 'prematch';

export interface ProbabilitiesOptions {
  /** One market, by the id the feed gives it, for example `186`. */
  marketId?: string | number;
  /** One line of that market, written as on `oddsChange`, for example `total=2.5|roundnr=1`. Needs `marketId`. */
  specifiers?: string;
  /** The book to read. Default: `live`. */
  product?: SosProduct;
}

export interface ProbabilitiesMarket {
  id: string;
  specifiers?: string;
  status: number;
  outcomes: Outcome[];
}

/** An event's current prices, as `/v1/probabilities/{eventId}/json` answers them. */
export interface Probabilities {
  /** Without the leading `sr:`, for example `match:72065192`. */
  eventId: string;
  /** The producer of the book read: 1 live, 3 pre-match. */
  productId: number;
  /** Epoch millis of the odds_change the prices come from. */
  timestamp: number;
  /** ISO 8601, when the server answered. */
  generatedAt: string;
  markets: ProbabilitiesMarket[];
}

/** `odds` resends the current prices; `stateful_messages` the settlements, rollbacks, bet stops and cancellations. */
export type EventRecoveryKind = 'odds' | 'stateful_messages';

export interface EventRecoveryOptions {
  /** The book to replay. Default: `live`. */
  product?: SosProduct;
}

/** The server's answer to a replay request: accepted, and to be delivered into `queue`. */
export interface EventRecoveryRequest {
  requestId: string;
  /** Without the leading `sr:`, for example `match:72065192`. */
  eventId: string;
  producerId: number;
  kind: EventRecoveryKind;
  queue: string;
  estimatedMessages: number;
  status: 'accepted';
}

export interface EventRecoveryStatus {
  requestId: string;
  eventId: string;
  kind: EventRecoveryKind;
  queue: string;
  status: 'pending' | 'in_progress' | 'completed' | 'failed';
  totalMessages: number;
  replayedMessages: number;
  /** ISO 8601. */
  startedAt: string;
  /** ISO 8601, once the replay has finished. */
  completedAt?: string;
}
