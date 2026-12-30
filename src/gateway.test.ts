import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "./config/env";
import { createGateway } from "./gateway";
import { createLogger } from "./logger";
import { FakeProvider } from "./whatsapp/providers/FakeProvider";

const API_KEY = "secret-key";
const PHONE = "5581988888888";

type Gateway = ReturnType<typeof createGateway>;

async function waitFor(condition: () => boolean): Promise<void> {
	for (let i = 0; i < 200 && !condition(); i++) {
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	expect(condition()).toBe(true);
}

function authedRequest(path: string, init: RequestInit = {}) {
	return new Request(`http://localhost${path}`, {
		...init,
		headers: { ...init.headers, Authorization: `Bearer ${API_KEY}` },
	});
}

describe("gateway", () => {
	let directory: string;
	let pulse: ReturnType<typeof Bun.serve>;
	let pulseStatus: number;
	/** Every webhook request Pulse got, accepted or not. */
	let received: { eventId: string; text: string }[];
	let gateways: Gateway[];

	function boot(provider = new FakeProvider()): Gateway {
		const config: Config = {
			server: { port: 3000, host: "0.0.0.0" },
			whatsapp: { provider: "fake", sessionPath: join(directory, "session") },
			auth: { apiKey: API_KEY },
			log: { level: "info" },
			webhook: {
				url: pulse.url.href,
				secret: "test-webhook-secret",
				outboxPath: join(directory, "data", "outbox.sqlite"),
			},
		};
		const gateway = createGateway(
			config,
			provider,
			createLogger({ write: () => {} }),
			{ baseDelayMs: 5, maxDelayMs: 20 },
		);
		gateways.push(gateway);
		return gateway;
	}

	function post(gateway: Gateway, path: string, body?: object) {
		return gateway.app.handle(
			authedRequest(path, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: body && JSON.stringify(body),
			}),
		);
	}

	beforeEach(async () => {
		directory = await mkdtemp(join(tmpdir(), "pulse-wpp-gateway-"));
		pulseStatus = 200;
		received = [];
		gateways = [];
		pulse = Bun.serve({
			port: 0,
			fetch: async (request) => {
				received.push((await request.json()) as (typeof received)[number]);
				return new Response(null, { status: pulseStatus });
			},
		});
	});

	afterEach(async () => {
		await Promise.all(gateways.map((gateway) => gateway.stop()));
		pulse.stop(true);
		await rm(directory, { recursive: true, force: true });
	});

	it("retries until Pulse accepts the event, with the same event id", async () => {
		const provider = new FakeProvider();
		boot(provider);
		pulseStatus = 503;

		provider.simulateIncomingMessage({ phone: PHONE, text: "hello" });
		await waitFor(() => received.length >= 2);
		pulseStatus = 200;
		const refused = received.length;
		await waitFor(() => received.length > refused);

		expect(new Set(received.map((event) => event.eventId)).size).toBe(1);
	});

	it("delivers after a restart what Pulse had not accepted", async () => {
		const provider = new FakeProvider();
		const first = boot(provider);
		pulseStatus = 503;
		await post(first, "/whatsapp/connect");
		provider.simulateQrScanned();
		await post(first, "/messages", { phone: PHONE, message: "hello" });
		await waitFor(() => received.length > 0);
		await first.stop();
		const eventId = received[0]?.eventId;
		received = [];
		pulseStatus = 200;

		boot();
		await waitFor(() => received.length === 1);

		expect(received[0]).toMatchObject({ eventId, text: "hello" });
	});

	it("does not deliver an accepted event again after a restart", async () => {
		const provider = new FakeProvider();
		const first = boot(provider);
		provider.simulateIncomingMessage({ phone: PHONE, text: "old" });
		await waitFor(() => received.length === 1);
		// Let the gateway read the response before it goes down.
		await Bun.sleep(20);
		await first.stop();

		const second = new FakeProvider();
		boot(second);
		second.simulateIncomingMessage({ phone: PHONE, text: "new" });
		await waitFor(() => received.length >= 2);

		expect(received.map((event) => event.text)).toEqual(["old", "new"]);
	});

	it("reports an API send to Pulse under the messageId Pulse chose", async () => {
		const provider = new FakeProvider();
		const gateway = boot(provider);
		await post(gateway, "/whatsapp/connect");
		provider.simulateQrScanned();
		const messageId = "3EB0C431A2F1D9E4B7A2F1";

		await post(gateway, "/messages", {
			phone: PHONE,
			message: "hello",
			messageId,
		});
		await waitFor(() => received.length === 1);

		expect(received[0]).toMatchObject({ messageId, origin: "gatewayApi" });
	});

	async function get(gateway: Gateway, path: string) {
		const response = await gateway.app.handle(authedRequest(path));
		return response.json();
	}

	it("connects on boot when a session is persisted", async () => {
		const gateway = boot(new FakeProvider({ persistedSession: true }));

		await gateway.connectPersistedSession();

		expect(await get(gateway, "/whatsapp/status")).toMatchObject({
			status: "connected",
		});
		expect(await get(gateway, "/whatsapp/qr")).toEqual({ qr: null });
	});

	it("does not start a QR flow on boot without a persisted session", async () => {
		const gateway = boot();

		await gateway.connectPersistedSession();

		expect(await get(gateway, "/whatsapp/status")).toEqual({
			status: "disconnected",
		});
		expect(await get(gateway, "/whatsapp/qr")).toEqual({ qr: null });
	});
});
