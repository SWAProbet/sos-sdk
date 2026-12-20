import { EventEmitter } from 'events';
import { AliveEvent } from '../types';

// The producer asked when no alive has named one yet: the live one, or the one of the stats for the stats queue.
export const LIVE_PRODUCER_ID = 1;
export const STATS_PRODUCER_ID = 2;

interface RecoveryRequest {
  producerId: number;
  requestId: string;
  estimatedMessages: number;
}

export class RecoveryManager extends EventEmitter {
  // Local clock, for the silence timer only. Restarted on every connect.
  private lastAliveAt: number = Date.now();
  // Per producer, the feed's own timestamp on its last alive: where a replay starts.
  private checkpoints = new Map<number, number>();
  // What a replay in flight, or one that failed, still has to start from.
  private owed: Map<number, number> | null = null;
  // Producers the server answered with a 403: final, so this client never asks for them again.
  private forbidden = new Set<number>();
  private monitoringSince: number | null = null;
  private lastAttemptAt = 0;
  private consumerQueue: string | null = null;
  private monitorTimer: NodeJS.Timeout | null = null;
  private isRecovering = false;

  constructor(
    private apiHost: string,
    private accessToken: string,
    private aliveTimeoutMs: number,
    private autoRecover: boolean,
    private apiBasePath: string = '/sos',
    private sport?: string,
    private defaultProducerId: number = LIVE_PRODUCER_ID,
  ) {
    super();
  }

  /**
   * Start monitoring alive messages. The silence timer restarts on each connect; the
   * checkpoints do not, because they say where the feed was last heard from.
   */
  startMonitoring(): void {
    this.lastAliveAt = Date.now();
    this.monitoringSince ??= Date.now();
    if (this.monitorTimer) return;

    this.monitorTimer = setInterval(() => {
      if (!this.autoRecover || this.isRecovering) return;
      if (Date.now() - this.lastAttemptAt < this.aliveTimeoutMs) return;

      const elapsed = Date.now() - this.lastAliveAt;
      if (elapsed > this.aliveTimeoutMs) {
        console.warn(`[SosSDK:Recovery] No alive for ${elapsed}ms, triggering recovery`);
        void this.triggerRecovery();
      } else if (this.owed) {
        console.warn('[SosSDK:Recovery] Retrying the recovery that failed');
        void this.triggerRecovery();
      }
    }, 5000);
  }

  stopMonitoring(): void {
    if (this.monitorTimer) {
      clearInterval(this.monitorTimer);
      this.monitorTimer = null;
    }
  }

  // The queue this connection consumes from, so the server can replay into it.
  setConsumerQueue(queue: string | null): void {
    this.consumerQueue = queue;
  }

  /**
   * Called when an alive message is received.
   */
  onAlive(event: AliveEvent): void {
    this.lastAliveAt = Date.now();
    const feedTime = Number.isFinite(event.timestamp) && event.timestamp > 0 ? event.timestamp : Date.now();
    // A replay carries old alives too; one of those must not move the checkpoint back.
    this.checkpoints.set(event.productId, Math.max(feedTime, this.checkpoints.get(event.productId) ?? 0));
  }

  /**
   * Called on reconnect: requests everything since the last alive before the drop.
   */
  async onReconnect(): Promise<void> {
    if (!this.autoRecover) return;
    await this.triggerRecovery();
  }

  private async triggerRecovery(): Promise<void> {
    if (this.isRecovering) return;
    this.isRecovering = true;
    this.lastAttemptAt = Date.now();
    // Held until a replay succeeds, so alives arriving meanwhile cannot move the start.
    this.owed ??= this.recoveryPoints();

    try {
      const requests: RecoveryRequest[] = [];
      for (const [producerId, after] of this.owed) {
        if (this.forbidden.has(producerId)) continue;
        const request = await this.initiate(producerId, after);
        if (request) requests.push(request);
      }
      // Every producer forbidden: no replay was started, so there is none to announce or wait for.
      if (requests.length === 0) {
        this.owed = null;
        return;
      }
      this.emit('recoveryStarted', {
        estimatedMessages: requests.reduce((total, request) => total + request.estimatedMessages, 0),
      });

      for (const request of requests) {
        await this.pollRecoveryStatus(request);
      }
      this.owed = null;
      this.emit('recoveryCompleted');
    } catch (err) {
      console.error('[SosSDK:Recovery] Error:', err);
      this.emit('error', err);
    } finally {
      this.isRecovering = false;
    }
  }

  // Every producer heard from, or this queue's own from the first connect when none was.
  private recoveryPoints(): Map<number, number> {
    if (this.checkpoints.size > 0) return new Map(this.checkpoints);
    return new Map([[this.defaultProducerId, this.monitoringSince ?? this.lastAliveAt]]);
  }

  private sportQuery(): string {
    return this.sport ? `&sport=${encodeURIComponent(this.sport)}` : '';
  }

  // Null where the server forbids the producer with a 403, which is reported here, once.
  private async initiate(producerId: number, after: number): Promise<RecoveryRequest | null> {
    const params = `after=${encodeURIComponent(new Date(after).toISOString())}`;
    const queue = this.consumerQueue ? `&consumer_queue=${encodeURIComponent(this.consumerQueue)}` : '';
    const url = `${this.apiHost}${this.apiBasePath}/recovery/${producerId}/initiate_request?${params}${queue}${this.sportQuery()}`;

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'X-API-Key': this.accessToken,
        'Content-Type': 'application/json',
      },
    });

    if (response.status === 403) {
      // The service's own refusal names its reason in the body's `error`: its last word on this producer.
      // A 403 with no such body is a gateway's (an address off the allow-list), which can lift: retry it.
      const body = await response.json().catch(() => null) as { error?: unknown } | null;
      if (typeof body?.error === 'string' && body.error !== '') {
        this.forbidden.add(producerId);
        const err = new Error(`Recovery forbidden for producer ${producerId}: ${body.error}`);
        console.error('[SosSDK:Recovery] Error:', err);
        this.emit('error', err);
        return null;
      }
    }

    if (!response.ok) {
      throw new Error(`Recovery request failed: ${response.status} ${response.statusText}`);
    }

    const result = await response.json() as { requestId: string; estimatedMessages: number };
    return { producerId, requestId: result.requestId, estimatedMessages: result.estimatedMessages };
  }

  private async pollRecoveryStatus(request: RecoveryRequest): Promise<void> {
    const maxAttempts = 60;
    for (let i = 0; i < maxAttempts; i++) {
      await new Promise(r => setTimeout(r, 2000));

      let status: { status: string };
      try {
        const url = `${this.apiHost}${this.apiBasePath}/recovery/${request.producerId}/status?request_id=${encodeURIComponent(request.requestId)}${this.sportQuery()}`;
        const response = await fetch(url, {
          headers: { 'X-API-Key': this.accessToken },
        });

        if (!response.ok) continue;
        status = await response.json() as { status: string };
      } catch {
        continue;
      }

      if (status.status === 'completed') return;
      if (status.status === 'failed') throw new Error('Recovery failed on server');
    }

    throw new Error('Recovery polling timed out');
  }
}
