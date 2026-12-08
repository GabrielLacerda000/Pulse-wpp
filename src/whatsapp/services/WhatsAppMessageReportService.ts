import { createHmac } from "node:crypto";
import type { Logger } from "pino";
import type { Config } from "../../config/env";
import type {
	WhatsAppMessage,
	WhatsAppProvider,
} from "../providers/WhatsAppProvider";

const DELIVERY_TIMEOUT_MS = 10_000;

/** The webhook payload documented in docs/pulse-integration.md. */
export type WhatsAppMessageEvent = { eventId: string } & WhatsAppMessage;

/**
 * Use case: tell Pulse about every direct message the gateway sees. One
 * attempt per event: no queue or retries here.
 */
export class WhatsAppMessageReportService {
	constructor(
		private readonly provider: WhatsAppProvider,
		private readonly webhook: Config["webhook"],
		private readonly logger: Logger,
	) {}

	start(): void {
		this.provider.onMessage((message) => {
			// deliver() handles its own failures, so it never rejects.
			void this.deliver({ eventId: crypto.randomUUID(), ...message });
		});
	}

	private async deliver(event: WhatsAppMessageEvent): Promise<void> {
		// Identifiers only: the event holds message content, never log it.
		const context = { eventId: event.eventId, messageId: event.messageId };
		const body = JSON.stringify(event);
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
				signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
			});
			if (!response.ok) {
				this.logger.error({
					event: "WEBHOOK_DELIVERY_FAILED",
					...context,
					status: response.status,
				});
				return;
			}
			this.logger.info({ event: "WEBHOOK_DELIVERED", ...context });
		} catch (error) {
			this.logger.error({
				event: "WEBHOOK_DELIVERY_FAILED",
				...context,
				error: error instanceof Error ? error.name : String(error),
			});
		}
	}
}
