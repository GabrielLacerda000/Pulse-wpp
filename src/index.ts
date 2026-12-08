import { loadConfig } from "./config/env";
import { createGateway } from "./gateway";
import { logger } from "./logger";
import { WhatsAppProviderFactory } from "./whatsapp/providers/WhatsAppProviderFactory";

const config = loadConfig();

const whatsappProvider = WhatsAppProviderFactory.create(
	config.whatsapp.provider,
	config.whatsapp.sessionPath,
	logger,
);
const gateway = createGateway(config, whatsappProvider, logger);
const app = gateway.app.listen(config.server.port);
void gateway.connectPersistedSession();

logger.info({
	event: "SERVICE_STARTED",
	port: app.server?.port,
	hostname: app.server?.hostname,
});

// RNF08: a WhatsApp-side failure (e.g. an error from a Baileys socket event,
// which runs outside any HTTP request) must never crash the process.
process.on("uncaughtException", (error) => {
	logger.error({ event: "PROVIDER_ERROR", error });
});
process.on("unhandledRejection", (error) => {
	logger.error({ event: "PROVIDER_ERROR", error });
});

function shutdown(signal: string): void {
	logger.info({ event: "SERVICE_STOPPED", signal });
	app.stop();
	process.exit(0);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
