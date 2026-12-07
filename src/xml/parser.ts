import { XMLParser } from 'fast-xml-parser';
import {
  OddsChangeEvent,
  BetSettlementEvent,
  BetStopEvent,
  BetCancelEvent,
  FixtureChangeEvent,
  SnapshotCompleteEvent,
  AliveEvent,
  EventActionEvent,
  EventStatisticsEvent,
  Side,
  Statistics,
  Market,
  Outcome,
  SettlementMarket,
  SettlementOutcome,
} from '../types';

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  allowBooleanAttributes: true,
  parseAttributeValue: true,
  isArray: (tagName) => ['market', 'outcome', 'competitor', 'result', 'stat', 'round'].includes(tagName),
});

export function parseSosXml(
  xml: string,
): OddsChangeEvent | BetSettlementEvent | BetStopEvent | BetCancelEvent | FixtureChangeEvent | SnapshotCompleteEvent | AliveEvent
  | EventActionEvent | EventStatisticsEvent | null {
  const parsed = xmlParser.parse(xml);

  if (parsed.odds_change) return parseOddsChange(parsed.odds_change);
  if (parsed.bet_settlement) return parseBetSettlement(parsed.bet_settlement);
  if (parsed.bet_stop) return parseBetStop(parsed.bet_stop);
  if (parsed.bet_cancel) return parseBetCancel(parsed.bet_cancel);
  if (parsed.fixture_change) return parseFixtureChange(parsed.fixture_change);
  if (parsed.snapshot_complete) return parseSnapshotComplete(parsed.snapshot_complete);
  if (parsed.alive) return parseAlive(parsed.alive);
  if (parsed.event_action) return parseEventAction(parsed.event_action);
  if (parsed.event_statistics) return parseEventStatistics(parsed.event_statistics);

  return null;
}

function parseOddsChange(oc: any): OddsChangeEvent {
  const markets: Market[] = [];

  const rawMarkets = oc.odds?.market || [];
  const marketArr = Array.isArray(rawMarkets) ? rawMarkets : [rawMarkets];

  for (const m of marketArr) {
    if (!m) continue;
    const rawOutcomes = m.outcome || [];
    const outcomeArr = Array.isArray(rawOutcomes) ? rawOutcomes : [rawOutcomes];

    const outcomes: Outcome[] = outcomeArr.map((o: any) => ({
      id: String(o['@_id']),
      odds: o['@_odds'] != null ? Number(o['@_odds']) : undefined,
      active: o['@_active'] === 1 || o['@_active'] === '1',
      probabilities: o['@_probabilities'] != null ? Number(o['@_probabilities']) : undefined,
    }));

    markets.push({
      id: Number(m['@_id']),
      specifiers: m['@_specifiers'] || undefined,
      status: Number(m['@_status']),
      outcomes,
    });
  }

  const ses = oc.sport_event_status || {};

  return {
    productId: Number(oc['@_product']),
    eventId: String(oc['@_event_id']),
    timestamp: Number(oc['@_timestamp']),
    sportEventStatus: {
      status: Number(ses['@_status'] ?? 0),
      matchStatus: Number(ses['@_match_status'] ?? 0),
      reporting: Number(ses['@_reporting'] ?? 0),
      homeScore: optionalNumber(ses['@_home_score']),
      awayScore: optionalNumber(ses['@_away_score']),
      clock: ses.clock ? {
        matchTime: ses.clock['@_match_time'],
        remainingTime: ses.clock['@_remaining_time'] != null ? String(ses.clock['@_remaining_time']) : undefined,
        stopped: optionalBoolean(ses.clock['@_stopped']),
        round: ses.clock['@_round'] != null ? Number(ses.clock['@_round']) : undefined,
      } : undefined,
    },
    markets,
  };
}

function parseBetSettlement(bs: any): BetSettlementEvent {
  const markets: SettlementMarket[] = [];

  const rawMarkets = bs.outcomes?.market || [];
  const marketArr = Array.isArray(rawMarkets) ? rawMarkets : [rawMarkets];

  for (const m of marketArr) {
    if (!m) continue;
    const rawOutcomes = m.outcome || [];
    const outcomeArr = Array.isArray(rawOutcomes) ? rawOutcomes : [rawOutcomes];

    const outcomes: SettlementOutcome[] = outcomeArr.map((o: any) => {
      const resultCode = String(o['@_result']);
      let result: SettlementOutcome['result'] = 'undecided';
      if (resultCode === '1') result = 'won';
      else if (resultCode === '0') result = 'lost';
      else if (resultCode === '-1') result = 'void';

      return {
        id: String(o['@_id']),
        result,
        voidFactor: o['@_void_factor'] != null && o['@_void_factor'] !== '' ? Number(o['@_void_factor']) : undefined,
        deadHeatFactor: o['@_dead_heat_factor'] != null && o['@_dead_heat_factor'] !== '' ? Number(o['@_dead_heat_factor']) : undefined,
      };
    });

    markets.push({
      id: Number(m['@_id']),
      specifiers: m['@_specifiers'] || undefined,
      voidReason: m['@_void_reason'] || undefined,
      outcomes,
    });
  }

  return {
    productId: Number(bs['@_product']),
    eventId: String(bs['@_event_id']),
    timestamp: Number(bs['@_timestamp']),
    certainty: Number(bs['@_certainty'] ?? 1),
    markets,
  };
}

function parseBetStop(stop: any): BetStopEvent {
  return {
    productId: Number(stop['@_product']),
    eventId: String(stop['@_event_id']),
    timestamp: Number(stop['@_timestamp']),
    // The server sends groups and market_status as attributes; older payloads used a child element.
    groups: String(stop['@_groups'] || stop.groups || 'all'),
    marketStatus: optionalNumber(stop['@_market_status']),
  };
}

function parseBetCancel(bc: any): BetCancelEvent {
  const rawMarkets = bc.market || [];
  const marketArr = Array.isArray(rawMarkets) ? rawMarkets : [rawMarkets];

  return {
    productId: Number(bc['@_product']),
    eventId: String(bc['@_event_id']),
    timestamp: Number(bc['@_timestamp']),
    startTime: bc['@_start_time'] != null ? Number(bc['@_start_time']) : undefined,
    endTime: bc['@_end_time'] != null ? Number(bc['@_end_time']) : undefined,
    markets: marketArr.filter(Boolean).map((m: any) => ({
      id: Number(m['@_id']),
      // Read as on odds_change and bet_settlement, so a cancelled line compares equal to its market.
      specifiers: m['@_specifiers'] || undefined,
      voidReason: m['@_void_reason'] != null ? m['@_void_reason'] : undefined,
    })),
  };
}

function parseFixtureChange(fc: any): FixtureChangeEvent {
  return {
    productId: Number(fc['@_product']),
    eventId: String(fc['@_event_id']),
    timestamp: Number(fc['@_timestamp']),
    startTime: fc['@_start_time'] != null ? Number(fc['@_start_time']) : undefined,
  };
}

function parseSnapshotComplete(sc: any): SnapshotCompleteEvent {
  return {
    productId: Number(sc['@_product']),
    requestId: String(sc['@_request_id']),
    timestamp: Number(sc['@_timestamp']),
  };
}

function parseAlive(alive: any): AliveEvent {
  return {
    productId: Number(alive['@_product']),
    timestamp: Number(alive['@_timestamp']),
    subscribed: alive['@_subscribed'] === 1 || alive['@_subscribed'] === '1',
  };
}

function parseEventAction(message: any): EventActionEvent {
  const action = message.action ?? {};
  const text = (name: string) => action[`@_${name}`] != null ? String(action[`@_${name}`]) : undefined;
  return {
    productId: Number(message['@_product']),
    eventId: String(message['@_event_id']),
    timestamp: Number(message['@_timestamp']),
    sequence: Number(message['@_sequence']),
    action: {
      id: String(action['@_id']),
      change: text('change') as EventActionEvent['action']['change'],
      type: String(action['@_type']),
      competitor: text('competitor') as Side | undefined,
      round: optionalNumber(action['@_round']),
      matchTime: text('match_time'),
      outcome: text('outcome') as EventActionEvent['action']['outcome'],
      target: text('target'),
      technique: text('technique'),
      significant: optionalBoolean(action['@_significant']),
      position: text('position'),
      method: text('method'),
      winner: text('winner') as Side | undefined,
    },
  };
}

function parseStatistics(element: any): Statistics {
  return Object.fromEntries((element?.stat ?? []).map((stat: any) =>
    [String(stat['@_name']), { home: Number(stat['@_home']), away: Number(stat['@_away']) }]));
}

function parseEventStatistics(message: any): EventStatisticsEvent {
  return {
    productId: Number(message['@_product']),
    eventId: String(message['@_event_id']),
    timestamp: Number(message['@_timestamp']),
    revision: Number(message['@_revision']),
    final: optionalBoolean(message['@_final']) ?? false,
    clock: message.clock ? {
      round: optionalNumber(message.clock['@_round']),
      matchTime: message.clock['@_match_time'] != null ? String(message.clock['@_match_time']) : undefined,
    } : undefined,
    totals: parseStatistics(message.totals),
    rounds: (message.round ?? []).map((round: any) => ({ number: Number(round['@_number']), stats: parseStatistics(round) })),
  };
}

// parseAttributeValue has already typed an attribute where it could ("3" is 3, "false" is
// false), so these take either form and answer undefined where the feed sent nothing usable.
function optionalNumber(value: unknown): number | undefined {
  const parsed = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof parsed === 'number' && !Number.isNaN(parsed) ? parsed : undefined;
}

function optionalBoolean(value: unknown): boolean | undefined {
  if (value === true || value === 'true' || value === 1 || value === '1') return true;
  if (value === false || value === 'false' || value === 0 || value === '0') return false;
  return undefined;
}

/**
 * Detect message type from raw XML without full parse.
 */
export function detectMessageType(xml: string): string | null {
  if (xml.includes('<odds_change')) return 'odds_change';
  if (xml.includes('<bet_settlement')) return 'bet_settlement';
  if (xml.includes('<bet_stop')) return 'bet_stop';
  if (xml.includes('<bet_cancel')) return 'bet_cancel';
  if (xml.includes('<fixture_change')) return 'fixture_change';
  if (xml.includes('<snapshot_complete')) return 'snapshot_complete';
  if (xml.includes('<alive')) return 'alive';
  if (xml.includes('<event_action')) return 'event_action';
  if (xml.includes('<event_statistics')) return 'event_statistics';
  return null;
}
