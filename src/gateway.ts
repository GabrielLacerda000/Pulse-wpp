import { Elysia } from "elysia";
import type { Logger } from "pino";
import type { Config } from "./config/env";
import { createAuthPlugin } from "./http/auth";
import { createErrorHandlerPlugin } from "./http/errorHandler";
import { healthPlugin } from "./http/health";
import { createMessagesPlugin } from "./http/messages";
import { createWhatsAppPlugin } from "./http/whatsapp";
import { WebhookOutbox } from "./whatsapp/outbox/WebhookOutbox";
import type { WhatsAppProvider } from "./whatsapp/providers/WhatsAppProvider";
import { WhatsAppConnectionService } from "./whatsapp/services/WhatsAppConnectionService";
import {
	type RetryDelays,
	WhatsAppMessageReportService,
} from "./whatsapp/services/WhatsAppMessageReportService";
import { WhatsAppMessageService } from "./whatsapp/services/WhatsAppMessageService";

/**
 * Wires the whole application around a provider. Listening on a port and
 * handling process signals stay with the caller.
 */
export function createGateway(
	config: Config,
	provider: WhatsAppProvider,
	logger: Logger,
	retryDelays?: RetryDelays,
) {
	const connectionService = new WhatsAppConnectionService(provider, logger);
	const messageService = new WhatsAppMessageService(provider, logger);
	const outbox = new WebhookOutbox(config.webhook.outboxPath);
	const reportService = new WhatsAppMessageReportService(
		provider,
		outbox,
		config.webhook,
		logger,
		retryDelays,
	);
	reportService.start();

	const app = new Elysia()
		.use(createErrorHandlerPlugin(logger))
		.use(createAuthPlugin(config, logger))
		.use(healthPlugin)
		.use(createWhatsAppPlugin(connectionService, logger))
		.use(createMessagesPlugin(messageService));

	return {
		app,
		/** To run on boot. A failure is logged: the API must stay up (RNF08). */
		async connectPersistedSession(): Promise<void> {
			try {
				await connectionService.connectPersistedSession();
			} catch (error) {
				logger.error({ event: "PROVIDER_ERROR", error });
			}
		},
		async stop(): Promise<void> {
			await reportService.stop();
			outbox.close();
		},
	};
}
