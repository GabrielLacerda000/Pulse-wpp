import { createHmac } from "node:crypto";
import type { Logger } from "pino";
import type { Config } from "../../config/env";
import type { OutboxEvent, WebhookOutbox } from "../outbox/WebhookOutbox";
import type {
	WhatsAppMessage,
	WhatsAppProvider,
} from "../providers/WhatsAppProvider";

const DELIVERY_TIMEOUT_MS = 10_000;

/** The webhook payload documented in docs/pulse-integration.md. */
export type WhatsAppMessageEvent = { eventId: string } & WhatsAppMessage;

export type RetryDelays = {
	baseDelayMs: number;
	maxDelayMs: number;
};

const DEFAULT_RETRY_DELAYS: RetryDelays = {
	baseDelayMs: 1_000,
	maxDelayMs: 60_000,
};

/**
 * Use case: tell Pulse about every direct message the gateway sees. Each event
 * is stored in the outbox before the first attempt and stays there until Pulse
 * accepts it, retried with exponential backoff for as long as that takes.
 * Requests go out one at a time.
 */
export class WhatsAppMessageReportService {
	private deliveries: Promise<void> = Promise.resolve();
	private readonly retryTimers = new Set<ReturnType<typeof setTimeout>>();
	private readonly stopping = new AbortController();

	constructor(
		private readonly provider: WhatsAppProvider,
		private readonly outbox: WebhookOutbox,
		private readonly webhook: Pick<Config["webhook"], "url" | "secret">,
		private readonly logger: Logger,
		private readonly retryDelays = DEFAULT_RETRY_DELAYS,
	) {}

	/** Resumes what an earlier run left in the outbox, then reports new messages. */
	start(): void {
		for (const event of this.outbox.pending()) {
			this.enqueue(event, 0);
		}
		this.provider.onMessage((message) => this.report(message));
	}

	/** Cancels retries and any request in flight; unsent events stay stored. */
	async stop(): Promise<void> {
		this.stopping.abort();
		for (const timer of this.retryTimers) {
			clearTimeout(timer);
		}
		this.retryTimers.clear();
		await this.deliveries;
	}

	private report(message: WhatsAppMessage): void {
		const eventId = crypto.randomUUID();
		const event: WhatsAppMessageEvent = { eventId, ...message };
		const entry = {
			eventId,
			messageId: message.messageId,
			body: JSON.stringify(event),
		};
		try {
			this.outbox.add(entry);
		} catch (error) {
			// Still worth sending, though a restart would now lose it. Throwing
			// would also drop the rest of the provider's batch.
			this.logOutboxError(entry, error);
		}
		this.enqueue(entry, 0);
	}

	private enqueue(event: OutboxEvent, failures: number): void {
		this.deliveries = this.deliveries.then(async () => {
			if (this.stopping.signal.aborted) {
				return;
			}
			if (!(await this.deliver(event))) {
				this.retryLater(event, failures);
				return;
			}
			try {
				this.outbox.remove(event.eventId);
			} catch (error) {
				// Stays stored, so the next boot sends it again. A rejection
				// here would stall every later delivery.
				this.logOutboxError(event, error);
			}
		});
	}

	private logOutboxError(
		{ eventId, messageId }: OutboxEvent,
		error: unknown,
	): void {
		this.logger.error({ event: "OUTBOX_ERROR", eventId, messageId, error });
	}

	private retryLater(event: OutboxEvent, failures: number): void {
		if (this.stopping.signal.aborted) {
			return;
		}
		const delay = Math.min(
			this.retryDelays.baseDelayMs * 2 ** failures,
			this.retryDelays.maxDelayMs,
		);
		const timer = setTimeout(() => {
			this.retryTimers.delete(timer);
			this.enqueue(event, failures + 1);
		}, delay);
		this.retryTimers.add(timer);
	}

	/** True once Pulse accepts the event. Never rejects. */
	private async deliver({
		eventId,
		messageId,
		body,
	}: OutboxEvent): Promise<boolean> {
		// Identifiers only: the body holds message content, never log it.
		const context = { eventId, messageId };
		const signature = createHmac("sha256", this.webhook.secret)
			.update(body)
			.digest("hex");

		try {
			const response = await fetch(this.webhook.url, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-pulse-signature": `sha256=${signature}`,
				},
				body,
				// Following a redirect could turn the POST into a bodyless GET
				// that looks like a successful delivery.
				redirect: "manual",
				signal: AbortSignal.any([
					this.stopping.signal,
					AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
				]),
			});
			if (!response.ok) {
				this.logger.error({
					event: "WEBHOOK_DELIVERY_FAILED",
					...context,
					status: response.status,
				});
				return false;
			}
			this.logger.info({ event: "WEBHOOK_DELIVERED", ...context });
			return true;
		} catch (error) {
			this.logger.error({
				event: "WEBHOOK_DELIVERY_FAILED",
				...context,
				error: error instanceof Error ? error.name : String(error),
			});
			return false;
		}
	}
}
