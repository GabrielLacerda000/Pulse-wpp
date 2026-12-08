import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createLogger } from "../../logger";
import { WebhookOutbox } from "../outbox/WebhookOutbox";
import { FakeProvider } from "../providers/FakeProvider";
import { WhatsAppMessageReportService } from "./WhatsAppMessageReportService";

const SECRET = "test-webhook-secret";
const PHONE = "5581988888888";

type ReceivedRequest = {
	method: string;
	headers: Headers;
	body: string;
};

async function hmacSha256Hex(secret: string, body: string): Promise<string> {
	const encoder = new TextEncoder();
	const key = await crypto.subtle.importKey(
		"raw",
		encoder.encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(body));
	return Buffer.from(signature).toString("hex");
}

async function waitFor(condition: () => boolean): Promise<void> {
	for (let i = 0; i < 200 && !condition(); i++) {
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	expect(condition()).toBe(true);
}

describe("WhatsAppMessageReportService", () => {
	let provider: FakeProvider;
	let server: ReturnType<typeof Bun.serve>;
	let requests: ReceivedRequest[];
	let responseStatus: number;
	let logLines: string[];

	let service: WhatsAppMessageReportService;
	let outbox: WebhookOutbox;

	function start(url: string) {
		outbox = new WebhookOutbox(":memory:");
		service = new WhatsAppMessageReportService(
			provider,
			outbox,
			{ url, secret: SECRET },
			createLogger({ write: (line) => logLines.push(line) }),
		);
		service.start();
	}

	beforeEach(() => {
		provider = new FakeProvider();
		requests = [];
		logLines = [];
		responseStatus = 200;
		server = Bun.serve({
			port: 0,
			fetch: async (request) => {
				requests.push({
					method: request.method,
					headers: request.headers,
					body: await request.text(),
				});
				return new Response(null, {
					status: responseStatus,
					headers: { location: "/elsewhere" },
				});
			},
		});
	});

	afterEach(async () => {
		await service.stop();
		server.stop(true);
	});

	it("posts each message to the webhook as a camelCase event", async () => {
		start(server.url.href);

		provider.simulateIncomingMessage({ phone: PHONE, text: "hello" });
		await waitFor(() => requests.length === 1);

		expect(requests[0]?.method).toBe("POST");
		expect(requests[0]?.headers.get("content-type")).toBe("application/json");
		expect(JSON.parse(requests[0]?.body ?? "")).toEqual({
			eventId: expect.any(String),
			messageId: expect.any(String),
			phone: PHONE,
			direction: "inbound",
			origin: "phone",
			type: "text",
			text: "hello",
			timestamp: expect.any(String),
		});
	});

	it("signs the exact request body with HMAC-SHA256", async () => {
		start(server.url.href);

		provider.simulateIncomingMessage({ phone: PHONE, text: "olá 👋" });
		await waitFor(() => requests.length === 1);

		const expected = await hmacSha256Hex(SECRET, requests[0]?.body ?? "");
		expect(requests[0]?.headers.get("x-pulse-signature")).toBe(
			`sha256=${expected}`,
		);
	});

	it("gives every event its own id", async () => {
		start(server.url.href);

		provider.simulateIncomingMessage({ phone: PHONE, text: "one" });
		provider.simulateIncomingMessage({ phone: PHONE, text: "two" });
		await waitFor(() => requests.length === 2);

		const ids = requests.map((request) => JSON.parse(request.body).eventId);
		expect(new Set(ids).size).toBe(2);
	});

	it("logs a delivery without the message content", async () => {
		start(server.url.href);

		provider.simulateIncomingMessage({ phone: PHONE, text: "top secret" });
		await waitFor(() => logLines.join("").includes("WEBHOOK_DELIVERED"));

		expect(logLines.join("")).not.toContain("top secret");
	});

	it.each([302, 500])(
		"logs a %i response as a failed delivery, without the content",
		async (status) => {
			responseStatus = status;
			start(server.url.href);

			provider.simulateIncomingMessage({ phone: PHONE, text: "top secret" });
			await waitFor(() =>
				logLines.join("").includes("WEBHOOK_DELIVERY_FAILED"),
			);

			expect(logLines.join("")).not.toContain("top secret");
			expect(requests).toHaveLength(1);
		},
	);

	it("still delivers a message the outbox cannot store", async () => {
		start(server.url.href);
		// A closed database stands in for a full disk or a locked file.
		outbox.close();

		provider.simulateIncomingMessage({ phone: PHONE, text: "top secret" });
		await waitFor(() => requests.length === 1);

		expect(logLines.join("")).toContain("OUTBOX_ERROR");
		expect(logLines.join("")).not.toContain("top secret");
	});

	it("logs an unreachable webhook as a failed delivery", async () => {
		const url = server.url.href;
		server.stop(true);
		start(url);

		provider.simulateIncomingMessage({ phone: PHONE, text: "top secret" });
		await waitFor(() => logLines.join("").includes("WEBHOOK_DELIVERY_FAILED"));

		expect(logLines.join("")).not.toContain("top secret");
	});
});
