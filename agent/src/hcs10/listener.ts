/**
 * Colending HCS-10 (OpenConvAI) listener.
 *
 * Any agent on Hedera can open a connection to Colending's inbound topic and ask it
 * what collateral is really worth, whether a price move is real, or for a loan quote.
 * Connection requests are accepted automatically; every message on a connection is
 * parsed (JSON or plain English) and answered on that connection topic.
 *
 * Built to never crash the host process: the SDK is loaded lazily, every poll is
 * wrapped, and errors back off instead of throwing.
 */
import { HELP_TEXT, ParsedRequest, parseRequest } from "./parser.js";
import { buildError, buildReply } from "./format.js";

export interface KoRemaBrain {
  quote(marketKey: "hbarx" | "hbar" | "sauce", collateralAmount: number, requestedUsdc: number): Promise<unknown>;
  /** "what is this really worth / is the price real" */
  assess(marketKey: "hbarx" | "hbar" | "sauce", collateralAmount?: number): Promise<unknown>;
  markets(): Promise<unknown>;
}

export interface Hcs10ListenerOptions {
  network?: "testnet" | "mainnet";
  accountId: string;
  privateKey: string;
  inboundTopicId: string;
  /** Poll interval in ms (default 6000). */
  pollMs?: number;
  /** Max backoff in ms after repeated errors (default 60000). */
  maxBackoffMs?: number;
  /** On restart, unanswered messages older than this are skipped (default 30 min). */
  replayWindowMs?: number;
  logger?: Pick<Console, "log" | "warn" | "error">;
}

interface ConnectionState {
  topicId: string;
  peerAccountId: string;
  lastSeq: number;
  lastActivity: number;
  requestSeq?: number;
}

interface ListenerStats {
  startedAt: string;
  running: boolean;
  network: string;
  accountId: string;
  inboundTopicId: string;
  connections: number;
  connectionRequestsAccepted: number;
  messagesAnswered: number;
  errors: number;
  consecutiveErrors: number;
  lastPollAt: string | null;
  lastError: string | null;
  lastAnsweredAt: string | null;
}

// The SDK is a large module tree. Keep its types out of our build surface.
type Hcs10ClientLike = {
  getMessages(topicId: string, options?: { sequenceNumber?: number | string; limit?: number; order?: "asc" | "desc" }): Promise<{ messages: any[] }>;
  handleConnectionRequest(inboundTopicId: string, requestingAccountId: string, connectionRequestId: number, feeConfig?: unknown, ttl?: number): Promise<{ connectionTopicId: string }>;
  sendMessage(connectionTopicId: string, data: string, memo?: string): Promise<unknown>;
  getMessageContent(data: string): Promise<string | ArrayBuffer>;
  extractAccountFromOperatorId(operatorId: string): string;
};

const ACTIVE_WINDOW_MS = 60 * 60 * 1000;
const IDLE_POLL_EVERY = 5;
const MAX_CONNECTIONS = 500;
const POLL_TIMEOUT_MS = 120_000;
const DEBUG = process.env.HCS10_DEBUG === "1";

function msgTime(m: any): number {
  if (m?.created instanceof Date) return m.created.getTime();
  const ts = Number(m?.consensus_timestamp);
  return Number.isFinite(ts) ? ts * 1000 : Date.now();
}

function accountOf(client: Hcs10ClientLike, operatorId: unknown): string {
  if (typeof operatorId !== "string" || !operatorId.includes("@")) return "";
  try {
    return client.extractAccountFromOperatorId(operatorId);
  } catch {
    return operatorId.split("@")[1] ?? "";
  }
}

export async function startHcs10Listener(
  brain: KoRemaBrain,
  opts: Hcs10ListenerOptions
): Promise<{ stop(): void; status(): object }> {
  const log = opts.logger ?? console;
  const network = opts.network ?? "testnet";
  const basePoll = Math.max(2000, opts.pollMs ?? 6000);
  const maxBackoff = Math.max(basePoll, opts.maxBackoffMs ?? 60000);
  const replayWindowMs = opts.replayWindowMs ?? 30 * 60 * 1000;

  if (!opts.accountId || !opts.privateKey || !opts.inboundTopicId) {
    throw new Error("HCS-10 listener needs accountId, privateKey and inboundTopicId");
  }

  const sdk: any = await import("@hashgraphonline/standards-sdk");
  const keyType = opts.privateKey.startsWith("0x") || /^3030/.test(opts.privateKey) ? "ecdsa" : "ed25519";
  const client: Hcs10ClientLike = new sdk.HCS10Client({
    network,
    operatorId: opts.accountId,
    operatorPrivateKey: opts.privateKey,
    keyType,
    logLevel: "warn",
    silent: false,
  });

  const stats: ListenerStats = {
    startedAt: new Date().toISOString(),
    running: true,
    network,
    accountId: opts.accountId,
    inboundTopicId: opts.inboundTopicId,
    connections: 0,
    connectionRequestsAccepted: 0,
    messagesAnswered: 0,
    errors: 0,
    consecutiveErrors: 0,
    lastPollAt: null,
    lastError: null,
    lastAnsweredAt: null,
  };

  const connections = new Map<string, ConnectionState>();
  const handledRequests = new Set<number>();
  let inboundCursor = 0;
  let tick = 0;
  let generation = 0; // bumped when a poll is abandoned by the watchdog
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;

  const noteError = (where: string, err: unknown) => {
    stats.errors += 1;
    stats.lastError = `${where}: ${(err as Error)?.message ?? String(err)}`.slice(0, 300);
    log.warn(`[hcs10] ${stats.lastError}`);
  };

  const addConnection = (c: ConnectionState) => {
    if (connections.has(c.topicId)) return;
    if (connections.size >= MAX_CONNECTIONS) {
      // Drop the least recently active connection from polling.
      let oldest: ConnectionState | null = null;
      for (const v of connections.values()) if (!oldest || v.lastActivity < oldest.lastActivity) oldest = v;
      if (oldest) connections.delete(oldest.topicId);
    }
    connections.set(c.topicId, c);
    stats.connections = connections.size;
  };

  async function answer(conn: ConnectionState, text: string): Promise<void> {
    let req: ParsedRequest;
    try {
      req = parseRequest(text);
    } catch {
      req = { op: "help" };
    }

    let reply: string;
    if (req.op === "help") {
      reply = req.reason ? `${req.reason}\n\n${HELP_TEXT}` : HELP_TEXT;
    } else {
      try {
        const result =
          req.op === "quote"
            ? await brain.quote(req.market, req.collateral, req.usdc)
            : req.op === "assess"
              ? await brain.assess(req.market, req.collateral)
              : await brain.markets();
        reply = buildReply(req, result);
      } catch (err) {
        noteError(`brain.${req.op}`, err);
        reply = buildError(req);
      }
    }
    await client.sendMessage(conn.topicId, reply, `ko-rema:${req.op}`);
    stats.messagesAnswered += 1;
    stats.lastAnsweredAt = new Date().toISOString();
    log.log(`[hcs10] answered ${req.op} on ${conn.topicId} for ${conn.peerAccountId}`);
  }

  async function acceptRequest(m: any): Promise<void> {
    const seq = Number(m.sequence_number);
    if (!Number.isFinite(seq) || handledRequests.has(seq)) return;
    const requester = accountOf(client, m.operator_id);
    if (!requester) {
      handledRequests.add(seq);
      return;
    }
    handledRequests.add(seq);
    log.log(`[hcs10] accepting connection request #${seq} from ${requester}`);
    try {
      const res = await client.handleConnectionRequest(opts.inboundTopicId, requester, seq);
      stats.connectionRequestsAccepted += 1;
      addConnection({
        topicId: res.connectionTopicId,
        peerAccountId: requester,
        lastSeq: 0,
        lastActivity: Date.now(),
        requestSeq: seq,
      });
      log.log(`[hcs10] connection ${res.connectionTopicId} opened with ${requester} (request #${seq})`);
    } catch (err) {
      // Let a later poll retry this request.
      handledRequests.delete(seq);
      throw err;
    }
  }

  /** Rebuild state from the inbound topic so a restart neither drops nor double answers. */
  async function bootstrap(): Promise<void> {
    const { messages } = await client.getMessages(opts.inboundTopicId);
    const requests: any[] = [];
    for (const m of messages) {
      const seq = Number(m.sequence_number) || 0;
      inboundCursor = Math.max(inboundCursor, seq);
      if (m.op === "connection_request") requests.push(m);
      if (m.op === "connection_created" && m.connection_topic_id) {
        const reqSeq = Number(m.connection_id);
        if (Number.isFinite(reqSeq)) handledRequests.add(reqSeq);
        addConnection({
          topicId: m.connection_topic_id,
          peerAccountId: m.connected_account_id ?? "",
          lastSeq: 0,
          lastActivity: msgTime(m),
          requestSeq: reqSeq,
        });
      }
    }
    // Recent requests that were never confirmed (agent was down) get accepted now.
    for (const r of requests) {
      const seq = Number(r.sequence_number);
      if (handledRequests.has(seq) || Date.now() - msgTime(r) > replayWindowMs) {
        handledRequests.add(seq);
        continue;
      }
      try {
        await acceptRequest(r);
      } catch (err) {
        noteError(`accept #${seq}`, err);
      }
    }
    // For each connection, start after our last reply; answer recent unanswered questions only.
    for (const conn of connections.values()) {
      if (conn.lastSeq > 0) continue; // just created above
      try {
        const { messages: msgs } = await client.getMessages(conn.topicId);
        let lastOurs = 0;
        let maxSeq = 0;
        for (const m of msgs) {
          const seq = Number(m.sequence_number) || 0;
          maxSeq = Math.max(maxSeq, seq);
          if (m.op === "close_connection") conn.lastActivity = 0;
          if (accountOf(client, m.operator_id) === opts.accountId) lastOurs = Math.max(lastOurs, seq);
          conn.lastActivity = Math.max(conn.lastActivity, msgTime(m));
        }
        const pending = msgs.filter(
          (m) =>
            m.op === "message" &&
            Number(m.sequence_number) > lastOurs &&
            accountOf(client, m.operator_id) !== opts.accountId &&
            Date.now() - msgTime(m) <= replayWindowMs
        );
        conn.lastSeq = pending.length ? lastOurs : maxSeq;
        if (msgs.some((m) => m.op === "close_connection")) {
          connections.delete(conn.topicId);
        }
      } catch (err) {
        noteError(`bootstrap ${conn.topicId}`, err);
      }
    }
    stats.connections = connections.size;
  }

  async function pollInbound(gen: number): Promise<void> {
    const { messages } = await client.getMessages(
      opts.inboundTopicId,
      inboundCursor > 0 ? { sequenceNumber: inboundCursor } : undefined // mirror node rejects gt:0
    );
    for (const m of messages) {
      if (gen !== generation) return; // abandoned poll
      const seq = Number(m.sequence_number) || 0;
      if (m.op === "connection_request") {
        await acceptRequest(m); // throws -> cursor not advanced past it
      }
      inboundCursor = Math.max(inboundCursor, seq);
    }
  }

  async function pollConnection(conn: ConnectionState, gen: number): Promise<void> {
    const { messages } = await client.getMessages(
      conn.topicId,
      conn.lastSeq > 0 ? { sequenceNumber: conn.lastSeq } : undefined
    );
    for (const m of messages) {
      if (gen !== generation) return; // abandoned poll
      const seq = Number(m.sequence_number) || 0;
      if (seq <= conn.lastSeq) continue;
      conn.lastActivity = Math.max(conn.lastActivity, msgTime(m));
      if (m.op === "close_connection") {
        connections.delete(conn.topicId);
        stats.connections = connections.size;
        log.log(`[hcs10] connection ${conn.topicId} closed by peer`);
        return;
      }
      const fromUs = accountOf(client, m.operator_id) === opts.accountId;
      if (m.op === "message" && !fromUs && m.data !== undefined) {
        let text: string = typeof m.data === "string" ? m.data : JSON.stringify(m.data);
        if (text.startsWith("hcs://1/")) {
          const content = await client.getMessageContent(text);
          text = typeof content === "string" ? content : Buffer.from(content).toString("utf8");
        }
        await answer(conn, text); // throws -> retried next poll
      }
      conn.lastSeq = seq;
    }
  }

  async function pollOnce(gen: number): Promise<void> {
    tick += 1;
    if (DEBUG) log.log(`[hcs10] poll #${tick} inbound>${inboundCursor} connections=${connections.size}`);
    stats.lastPollAt = new Date().toISOString();
    const t0 = Date.now();
    await pollInbound(gen);
    if (DEBUG) log.log(`[hcs10] inbound poll took ${Date.now() - t0}ms`);
    const now = Date.now();
    for (const conn of [...connections.values()]) {
      if (stopped || gen !== generation) return;
      const active = now - conn.lastActivity < ACTIVE_WINDOW_MS;
      if (!active && tick % IDLE_POLL_EVERY !== 0) continue;
      try {
        const t1 = Date.now();
        await pollConnection(conn, gen);
        if (DEBUG) log.log(`[hcs10] ${conn.topicId} poll took ${Date.now() - t1}ms`);
      } catch (err) {
        noteError(`poll ${conn.topicId}`, err);
      }
    }
  }

  const schedule = (ms: number) => {
    if (stopped) return;
    timer = setTimeout(loop, ms);
    timer.unref?.();
  };

  async function loop(): Promise<void> {
    if (stopped) return;
    try {
      // Watchdog: a hung mirror-node or Hedera call must not freeze the loop forever.
      let watchdog: NodeJS.Timeout | undefined;
      const gen = ++generation;
      await Promise.race([
        pollOnce(gen),
        new Promise<never>((_, reject) => {
          watchdog = setTimeout(() => reject(new Error(`poll exceeded ${POLL_TIMEOUT_MS / 1000}s`)), POLL_TIMEOUT_MS);
        }),
      ]).finally(() => clearTimeout(watchdog));
      stats.consecutiveErrors = 0;
      schedule(basePoll);
    } catch (err) {
      stats.consecutiveErrors += 1;
      noteError("poll", err);
      schedule(Math.min(maxBackoff, basePoll * 2 ** Math.min(stats.consecutiveErrors, 6)));
    }
  }

  try {
    await bootstrap();
  } catch (err) {
    noteError("bootstrap", err);
  }
  log.log(
    `[hcs10] Colending listening on inbound topic ${opts.inboundTopicId} as ${opts.accountId} (${network}), ${connections.size} known connections`
  );
  schedule(500);

  return {
    stop() {
      stopped = true;
      stats.running = false;
      if (timer) clearTimeout(timer);
    },
    status() {
      return { ...stats, connections: connections.size };
    },
  };
}
