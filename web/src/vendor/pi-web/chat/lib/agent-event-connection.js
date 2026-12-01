import { PlatformEventSource } from "../../../../components/bot/pi-chat/transport";
export class AgentEventConnectionError extends Error {
    status;
    constructor(status, message) {
        super(message ?? (status === "ready_timeout"
            ? "Timed out starting the agent session. Please try again."
            : "Failed to connect to the agent event stream. Please try again."));
        this.status = status;
        this.name = "AgentEventConnectionError";
    }
}
const EVENT_SOURCE_OPEN = 1;
/** Owns the PlatformEventSource, agent-readiness handshake, and passive reconnect. */
export class AgentEventConnection {
    options;
    current = null;
    retry = null;
    retryGeneration = 0;
    endedSessionId = null;
    // Bookkeeping for snapshot() only: nothing here decides what the connection does.
    opens = 0;
    retries = 0;
    lastError = null;
    lastClose = null;
    constructor(options) {
        this.options = options;
    }
    /**
     * `reason` only labels the close in snapshot(). An idle connection left by an error no close has
     * ended yet (a startup error, a retry nobody wanted) is stamped too: the close ends that outage.
     */
    close(reason) {
        const openError = this.lastError !== null && !(this.lastClose && this.lastClose.at >= this.lastError.at);
        if (this.current || this.retry || openError)
            this.lastClose = { reason: reason ?? null, at: Date.now() };
        this.stopRetrying();
        if (this.current)
            this.discard(this.current, new AgentEventConnectionError("closed"));
    }
    /** What the connection holds now, as a plain copy. Reads fields only: it opens, closes and arms nothing. */
    snapshot() {
        const connection = this.current;
        const retry = this.retry;
        return {
            sessionId: connection?.sessionId ?? retry?.sessionId ?? null,
            state: connection ? (connection.attempt.ready ? "connected" : "connecting") : retry ? "retrying" : "idle",
            readyState: connection ? connection.source.readyState : null,
            openedAt: connection?.openedAt ?? null,
            connectedAt: connection?.connectedAt ?? null,
            lastSeenAt: connection?.lastSeenAt ?? null,
            lastHeartbeatAt: connection?.lastHeartbeatAt ?? null,
            events: connection?.events ?? 0,
            opens: this.opens,
            retries: this.retries,
            retryDueAt: retry?.dueAt ?? null,
            watchdogArmed: Boolean(connection && connection.watchdog !== null),
            staleAfterMs: this.options.staleAfterMs ?? null,
            lastError: this.lastError ? { ...this.lastError } : null,
            lastClose: this.lastClose ? { ...this.lastClose } : null,
        };
    }
    maintain(sessionId) {
        if (this.endedSessionId === sessionId || !this.options.shouldMaintain(sessionId))
            return;
        const retryGeneration = this.retryGeneration;
        void this.ensureConnected(sessionId).catch((error) => {
            if (retryGeneration !== this.retryGeneration)
                return;
            if (error instanceof AgentEventConnectionError) {
                if (error.status === "startup_error")
                    this.stopRetrying();
                else
                    this.scheduleRetry(sessionId);
            }
            else {
                this.options.onUnexpectedError?.(error);
            }
        });
    }
    async ensureConnected(sessionId) {
        if (this.endedSessionId === sessionId)
            throw new AgentEventConnectionError("closed");
        while (true) {
            let connection = this.current;
            if (!connection || connection.sessionId !== sessionId) {
                connection = this.open(sessionId);
            }
            else if (connection.attempt.ready
                && connection.source.readyState === EVENT_SOURCE_OPEN) {
                return;
            }
            await connection.attempt.promise;
            if (this.current !== connection) {
                if (this.current?.sessionId === sessionId)
                    continue;
                throw new AgentEventConnectionError("closed");
            }
            if (connection.source.readyState === EVENT_SOURCE_OPEN)
                return;
            // A once-ready PlatformEventSource may otherwise remain CONNECTING indefinitely.
            this.lastClose = { reason: "stuck", at: Date.now() };
            this.discard(connection, new AgentEventConnectionError("closed"));
        }
    }
    open(sessionId) {
        if (this.current) {
            this.lastClose = { reason: "replaced", at: Date.now() };
            this.discard(this.current, new AgentEventConnectionError("closed"));
        }
        let source;
        try {
            source = this.options.createSource(sessionId);
        }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.lastError = { reason: "error", message, at: Date.now() };
            throw new AgentEventConnectionError("closed", message);
        }
        this.opens += 1;
        let settled = false;
        let resolve;
        let reject;
        const promise = new Promise((resolvePromise, rejectPromise) => {
            resolve = resolvePromise;
            reject = rejectPromise;
        });
        const timeout = setTimeout(() => {
            this.fail(connection, new AgentEventConnectionError("ready_timeout"), "ready_timeout");
        }, this.options.readinessTimeoutMs);
        const attempt = {
            promise,
            ready: false,
            succeed() {
                if (settled)
                    return;
                settled = true;
                clearTimeout(timeout);
                resolve();
            },
            fail(error) {
                if (settled)
                    return;
                settled = true;
                clearTimeout(timeout);
                reject(error);
            },
        };
        const openedAt = Date.now();
        const connection = {
            sessionId,
            source,
            attempt,
            watchdog: null,
            openedAt,
            connectedAt: null,
            lastSeenAt: null,
            lastHeartbeatAt: null,
            events: 0,
        };
        this.current = connection;
        source.onmessage = (message) => {
            if (this.current !== connection)
                return;
            connection.lastSeenAt = Date.now();
            let event;
            try {
                event = JSON.parse(message.data);
            }
            catch {
                return;
            }
            if (event.type === "session_ended" && event.sessionId === sessionId) {
                this.endedSessionId = sessionId;
                this.close();
                this.options.onEvent(event);
                return;
            }
            if (event.type === "heartbeat") {
                connection.lastHeartbeatAt = connection.lastSeenAt;
                return;
            }
            if (event.type === "connected") {
                connection.connectedAt ??= connection.lastSeenAt;
                attempt.ready = true;
                attempt.succeed();
                this.stopRetrying();
                const staleAfterMs = this.options.staleAfterMs;
                if (staleAfterMs && connection.watchdog === null) {
                    // Checked against the clock, so a background tab's throttled timer
                    // only reconnects later, never wrongly.
                    connection.watchdog = setInterval(() => {
                        if (Date.now() - (connection.lastSeenAt ?? openedAt) > staleAfterMs) {
                            this.fail(connection, new AgentEventConnectionError("closed"), "stale");
                        }
                    }, Math.max(1_000, Math.floor(staleAfterMs / 3)));
                }
            }
            else if (event.type === "startup_error") {
                const message = typeof event.errorMessage === "string" ? event.errorMessage : undefined;
                this.fail(connection, new AgentEventConnectionError("startup_error", message), "startup_error");
                return;
            }
            connection.events += 1;
            this.options.onEvent(event);
        };
        source.onerror = () => {
            this.fail(connection, new AgentEventConnectionError("closed"), "error");
        };
        return connection;
    }
    fail(connection, error, reason) {
        if (this.current !== connection)
            return;
        this.lastError = { reason, message: reason === "startup_error" ? error.message : null, at: Date.now() };
        this.discard(connection, error);
        if (error.status === "startup_error")
            this.stopRetrying();
        else
            this.scheduleRetry(connection.sessionId);
    }
    discard(connection, error) {
        if (connection.watchdog !== null)
            clearInterval(connection.watchdog);
        connection.watchdog = null;
        connection.attempt.fail(error);
        connection.source.close();
        if (this.current === connection)
            this.current = null;
    }
    scheduleRetry(sessionId) {
        if (!this.options.shouldMaintain(sessionId))
            return;
        if (this.retry?.sessionId === sessionId)
            return;
        this.clearRetry();
        const timer = setTimeout(() => {
            if (this.retry?.timer !== timer)
                return;
            this.retry = null;
            this.retries += 1;
            this.maintain(sessionId);
        }, this.options.reconnectDelayMs);
        this.retry = { sessionId, timer, dueAt: Date.now() + this.options.reconnectDelayMs };
    }
    stopRetrying() {
        this.retryGeneration += 1;
        this.clearRetry();
    }
    clearRetry() {
        if (this.retry)
            clearTimeout(this.retry.timer);
        this.retry = null;
    }
}
/**
 * How long a page waits for a lease reply. Over HTTP/1.1 a request queued behind six open
 * streams never leaves the browser, so no answer in time reads as a starved pool.
 */
export const SESSION_LEASE_TIMEOUT_MS = 5_000;
/**
 * Whether the server reports anything under way in the session: a run, a queued prompt, a `!`
 * command, a compaction, an extension dialog waiting for an answer, or a subagent left to finish
 * (its end starts a turn there). A hidden page keeps or reopens the session's stream while it does.
 */
export function sessionLeaseShowsActivity(reply) {
    if (!reply || reply === "unanswered")
        return false;
    return Boolean(reply.running || reply.awaitingInput || reply.subagentsActive);
}
/**
 * Whether a page hidden past its grace may close the selected session's stream (#1283): only when
 * the lease reply shows nothing under way. `"unanswered"` (no reply within SESSION_LEASE_TIMEOUT_MS,
 * or no network) releases: the pool is starved, which is what the release is for, or the stream
 * is down anyway. `null` (the server answered with an error) keeps the stream until the next check.
 */
export function canReleaseHiddenEventStream(reply) {
    if (reply === "unanswered")
        return true;
    if (!reply)
        return false;
    return !sessionLeaseShowsActivity(reply);
}
