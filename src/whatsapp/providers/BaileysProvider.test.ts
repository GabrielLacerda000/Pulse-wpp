import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeMessageContent } from "@whiskeysockets/baileys/lib/Utils/messages";
import { createLogger } from "../../logger";
import type { WhatsAppMessage } from "./WhatsAppProvider";

type ConnectionUpdate = {
	qr?: string;
	connection?: "open" | "connecting" | "close";
	lastDisconnect?: { error: unknown };
};

let sentMessages: Array<{ jid: string; text: string }> = [];
let fakeSocket: {
	ev: { on: (event: string, handler: (payload: unknown) => void) => void };
	ws: { on: (event: string, handler: (node: unknown) => void) => void };
	user: { id: string } | undefined;
	sendMessage: (
		jid: string,
		content: { text: string },
	) => Promise<{ key: { id: string } } | undefined>;
	onWhatsApp: (
		...phoneNumber: string[]
	) => Promise<{ jid: string; exists: boolean }[] | undefined>;
	end: (error: Error | undefined) => void;
};
let handlers: Record<string, (payload: unknown) => void>;
let savedCreds: number;
let endCalls: number;
let remainingSocketFailures = 0;
let onWhatsAppExists = true;
let onWhatsAppJidOverride: string | undefined;
let onWhatsAppExistsByPhone: Record<string, boolean> | undefined;
let onWhatsAppCalls: string[] = [];

function emitConnectionUpdate(update: ConnectionUpdate) {
	handlers["connection.update"]?.(update);
}

mock.module("@whiskeysockets/baileys", () => ({
	__esModule: true,
	default: () => {
		if (remainingSocketFailures > 0) {
			remainingSocketFailures--;
			throw new Error("socket setup failed");
		}
		return fakeSocket;
	},
	DisconnectReason: { loggedOut: 401 },
	normalizeMessageContent,
	generateMessageIDV2: () => "wa-message-1",
	fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 0] }),
	useMultiFileAuthState: async () => ({
		state: { creds: {}, keys: {} },
		saveCreds: async () => {
			savedCreds++;
		},
	}),
}));

const { BaileysProvider } = await import("./BaileysProvider");

function silentLogger() {
	return createLogger({ write: () => {} });
}

describe("BaileysProvider", () => {
	let sessionPath: string;

	beforeEach(async () => {
		sessionPath = await mkdtemp(join(tmpdir(), "pulse-wpp-session-"));
		sentMessages = [];
		handlers = {};
		savedCreds = 0;
		endCalls = 0;
		remainingSocketFailures = 0;
		onWhatsAppExists = true;
		onWhatsAppJidOverride = undefined;
		onWhatsAppExistsByPhone = undefined;
		onWhatsAppCalls = [];
		fakeSocket = {
			ev: {
				on: (event, handler) => {
					handlers[event] = handler;
				},
			},
			ws: {
				on: (event, handler) => {
					handlers[event] = handler;
				},
			},
			user: undefined,
			sendMessage: async (jid, content) => {
				sentMessages.push({ jid, text: content.text });
				return { key: { id: "wa-message-1" } };
			},
			onWhatsApp: async (phoneNumber) => {
				onWhatsAppCalls.push(phoneNumber);
				return [
					{
						jid: onWhatsAppJidOverride ?? `${phoneNumber}@s.whatsapp.net`,
						exists: onWhatsAppExistsByPhone?.[phoneNumber] ?? onWhatsAppExists,
					},
				];
			},
			end: () => {
				endCalls++;
			},
		};
	});

	afterEach(async () => {
		await rm(sessionPath, { recursive: true, force: true });
	});

	it.each([
		['{"me":{"id":"5582999999999:1@s.whatsapp.net"}}', true],
		['{"registered":false}', false],
		["not json", false],
	])("reads %s as a persisted session: %p", async (creds, expected) => {
		await writeFile(join(sessionPath, "creds.json"), creds);
		const provider = new BaileysProvider(sessionPath, silentLogger());

		expect(await provider.hasPersistedSession()).toBe(expected);
	});

	it("has no persisted session without a creds file", async () => {
		const provider = new BaileysProvider(sessionPath, silentLogger());

		expect(await provider.hasPersistedSession()).toBe(false);
	});

	it("starts connecting and moves to qr_required when a QR is emitted", async () => {
		const provider = new BaileysProvider(sessionPath, silentLogger());

		const connecting = provider.connect();
		await connecting;
		emitConnectionUpdate({ qr: "real-qr-data" });

		expect(await provider.getStatus()).toEqual({ status: "qr_required" });
		expect(await provider.getQrCode()).toBe("real-qr-data");
	});

	it("moves to connected with the phone number once the socket opens", async () => {
		const provider = new BaileysProvider(sessionPath, silentLogger());
		await provider.connect();
		fakeSocket.user = { id: "5582999999999:12@s.whatsapp.net" };

		emitConnectionUpdate({ connection: "open" });

		expect(await provider.getStatus()).toEqual({
			status: "connected",
			phone: "5582999999999",
		});
		expect(await provider.getQrCode()).toBeNull();
	});

	it("resets to disconnected when setting up the connection fails", async () => {
		await rm(sessionPath, { recursive: true, force: true });
		await writeFile(sessionPath, "not a directory");
		const provider = new BaileysProvider(sessionPath, silentLogger());

		await expect(provider.connect()).rejects.toThrow();

		expect(await provider.getStatus()).toEqual({ status: "disconnected" });
	});

	it("persists credentials via saveCreds on creds.update", async () => {
		const provider = new BaileysProvider(sessionPath, silentLogger());
		await provider.connect();

		handlers["creds.update"]?.(undefined);
		await new Promise((resolve) => setImmediate(resolve));

		expect(savedCreds).toBe(1);
	});

	it("sends a message once connected", async () => {
		const provider = new BaileysProvider(sessionPath, silentLogger());
		await provider.connect();
		fakeSocket.user = { id: "5582999999999@s.whatsapp.net" };
		emitConnectionUpdate({ connection: "open" });

		const result = await provider.sendMessage("5581988888888", "hello");

		expect(result).toEqual({ success: true, messageId: "wa-message-1" });
		expect(sentMessages).toEqual([
			{ jid: "5581988888888@s.whatsapp.net", text: "hello" },
		]);
	});

	it("sends to the JID onWhatsApp resolves, not one rebuilt from the input phone", async () => {
		const provider = new BaileysProvider(sessionPath, silentLogger());
		await provider.connect();
		fakeSocket.user = { id: "5582999999999@s.whatsapp.net" };
		emitConnectionUpdate({ connection: "open" });
		// Brazilian 9th-digit ambiguity: the account WhatsApp resolves for
		// this number is registered under a JID with a different digit count
		// than the phone we were given.
		onWhatsAppJidOverride = "558188888888@s.whatsapp.net";

		const result = await provider.sendMessage("5581988888888", "hello");

		expect(result).toEqual({ success: true, messageId: "wa-message-1" });
		expect(sentMessages).toEqual([
			{ jid: "558188888888@s.whatsapp.net", text: "hello" },
		]);
	});

	it("fails to send a message to a phone number with no WhatsApp account", async () => {
		const provider = new BaileysProvider(sessionPath, silentLogger());
		await provider.connect();
		fakeSocket.user = { id: "5582999999999@s.whatsapp.net" };
		emitConnectionUpdate({ connection: "open" });
		onWhatsAppExists = false;

		const result = await provider.sendMessage("5581988888888", "hello");

		expect(result).toEqual({
			success: false,
			error: "Phone number is not registered on WhatsApp.",
		});
		expect(sentMessages).toEqual([]);
	});

	it("retries with the Brazilian 9th digit inserted when the plain number isn't found", async () => {
		const provider = new BaileysProvider(sessionPath, silentLogger());
		await provider.connect();
		fakeSocket.user = { id: "5582999999999@s.whatsapp.net" };
		emitConnectionUpdate({ connection: "open" });
		onWhatsAppExists = false;
		onWhatsAppExistsByPhone = { "5581988888888": true };

		const result = await provider.sendMessage("558188888888", "hello");

		expect(result).toEqual({ success: true, messageId: "wa-message-1" });
		expect(onWhatsAppCalls).toEqual(["558188888888", "5581988888888"]);
		expect(sentMessages).toEqual([
			{ jid: "5581988888888@s.whatsapp.net", text: "hello" },
		]);
	});

	it("fails to send a message when neither the plain nor the 9th-digit variant is registered", async () => {
		const provider = new BaileysProvider(sessionPath, silentLogger());
		await provider.connect();
		fakeSocket.user = { id: "5582999999999@s.whatsapp.net" };
		emitConnectionUpdate({ connection: "open" });
		onWhatsAppExists = false;

		const result = await provider.sendMessage("558188888888", "hello");

		expect(result).toEqual({
			success: false,
			error: "Phone number is not registered on WhatsApp.",
		});
		expect(onWhatsAppCalls).toEqual(["558188888888", "5581988888888"]);
		expect(sentMessages).toEqual([]);
	});

	it("fails to send a message when not connected", async () => {
		const provider = new BaileysProvider(sessionPath, silentLogger());

		const result = await provider.sendMessage("5581988888888", "hello");

		expect(result).toEqual({
			success: false,
			error: "WhatsApp is not connected.",
		});
	});

	describe("send outcome", () => {
		const MESSAGE_ID = "3EB0C431A2F1D9E4B7A2F1";

		async function connectedProvider() {
			const provider = new BaileysProvider(sessionPath, silentLogger());
			await provider.connect();
			fakeSocket.user = { id: "5582999999999@s.whatsapp.net" };
			emitConnectionUpdate({ connection: "open" });
			return provider;
		}

		function echoOrigins(provider: InstanceType<typeof BaileysProvider>) {
			const origins: string[] = [];
			provider.onMessage((message) => origins.push(message.origin));
			return () => {
				handlers["messages.upsert"]?.({
					type: "append",
					messages: [
						{
							key: {
								remoteJid: "5581988888888@s.whatsapp.net",
								fromMe: true,
								id: MESSAGE_ID,
							},
							messageTimestamp: 1_790_000_000,
							message: { conversation: "hello" },
						},
					],
				});
				return origins;
			};
		}

		it.each([
			[
				"throws",
				async () => {
					throw new Error("Timed Out");
				},
			],
			["returns no message", async () => undefined],
		])(
			"is unconfirmed when the socket %s, and a late echo is still the gateway's",
			async (_, send) => {
				const provider = await connectedProvider();
				const echo = echoOrigins(provider);
				fakeSocket.sendMessage = send;

				const result = await provider.sendMessage(
					"5581988888888",
					"hello",
					MESSAGE_ID,
				);

				expect(result).toMatchObject({ success: false, unconfirmed: true });
				expect(echo()).toEqual(["gatewayApi"]);
			},
		);

		it("is a certain failure when onWhatsApp throws", async () => {
			const provider = await connectedProvider();
			fakeSocket.onWhatsApp = async () => {
				throw new Error("Timed Out");
			};

			const result = await provider.sendMessage("5581988888888", "hello");

			expect(result).toEqual({
				success: false,
				error: "Failed to send message.",
			});
			expect(sentMessages).toEqual([]);
		});

		it("is a certain failure when the socket closes before the send", async () => {
			const provider = await connectedProvider();
			const onWhatsApp = fakeSocket.onWhatsApp;
			fakeSocket.onWhatsApp = async (phone) => {
				emitConnectionUpdate({ connection: "close" });
				return onWhatsApp(phone);
			};

			const result = await provider.sendMessage("5581988888888", "hello");
			await provider.disconnect();

			expect(result).toEqual({
				success: false,
				error: "WhatsApp is not connected.",
			});
			expect(sentMessages).toEqual([]);
		});
	});

	it("closes the socket and keeps the session on disconnect", async () => {
		const provider = new BaileysProvider(sessionPath, silentLogger());
		await provider.connect();
		fakeSocket.user = { id: "5582999999999@s.whatsapp.net" };
		emitConnectionUpdate({ connection: "open" });

		await provider.disconnect();

		expect(endCalls).toBe(1);
		expect(await provider.getStatus()).toEqual({ status: "disconnected" });
		expect(await stat(sessionPath)).toBeTruthy();
	});

	it("moves to logged_out and clears the session when the socket reports a logout", async () => {
		const provider = new BaileysProvider(sessionPath, silentLogger());
		await provider.connect();
		fakeSocket.user = { id: "5582999999999@s.whatsapp.net" };
		emitConnectionUpdate({ connection: "open" });

		emitConnectionUpdate({
			connection: "close",
			lastDisconnect: { error: { output: { statusCode: 401 } } },
		});

		expect(await provider.getStatus()).toEqual({ status: "logged_out" });
		await new Promise((resolve) => setTimeout(resolve, 0));
		await expect(stat(sessionPath)).rejects.toThrow();
	});

	it("does not auto-reconnect after a logout, and requires a fresh connect/QR flow", async () => {
		const provider = new BaileysProvider(sessionPath, silentLogger());
		await provider.connect();
		fakeSocket.user = { id: "5582999999999@s.whatsapp.net" };
		emitConnectionUpdate({ connection: "open" });

		emitConnectionUpdate({
			connection: "close",
			lastDisconnect: { error: { output: { statusCode: 401 } } },
		});

		await new Promise((resolve) => setTimeout(resolve, 0));
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(await provider.getStatus()).toEqual({ status: "logged_out" });

		await provider.connect();
		emitConnectionUpdate({ qr: "fresh-qr-data" });

		expect(await provider.getStatus()).toEqual({ status: "qr_required" });
		expect(await provider.getQrCode()).toBe("fresh-qr-data");
	});

	it("moves to disconnected without clearing the session on a non-logout close", async () => {
		const provider = new BaileysProvider(sessionPath, silentLogger());
		await provider.connect();
		fakeSocket.user = { id: "5582999999999@s.whatsapp.net" };
		emitConnectionUpdate({ connection: "open" });

		emitConnectionUpdate({
			connection: "close",
			lastDisconnect: { error: { output: { statusCode: 428 } } },
		});

		expect(await provider.getStatus()).toEqual({ status: "disconnected" });
		expect(await stat(sessionPath)).toBeTruthy();
	});

	it("automatically reconnects using the persisted session after a transient disconnect", async () => {
		const provider = new BaileysProvider(sessionPath, silentLogger());
		await provider.connect();
		fakeSocket.user = { id: "5582999999999@s.whatsapp.net" };
		emitConnectionUpdate({ connection: "open" });

		emitConnectionUpdate({
			connection: "close",
			lastDisconnect: { error: { output: { statusCode: 428 } } },
		});

		// Let the fire-and-forget reconnect run: it re-enters connect(),
		// which awaits the (mocked) session/version setup before creating a
		// new socket.
		await new Promise((resolve) => setTimeout(resolve, 0));
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(await provider.getStatus()).toEqual({ status: "connecting" });
		expect(await provider.getQrCode()).toBeNull();

		fakeSocket.user = { id: "5582999999999@s.whatsapp.net" };
		emitConnectionUpdate({ connection: "open" });

		expect(await provider.getStatus()).toEqual({
			status: "connected",
			phone: "5582999999999",
		});
	});

	it("retries the automatic reconnect after a failed attempt", async () => {
		const provider = new BaileysProvider(sessionPath, silentLogger(), 0);
		await provider.connect();
		fakeSocket.user = { id: "5582999999999@s.whatsapp.net" };
		emitConnectionUpdate({ connection: "open" });

		remainingSocketFailures = 1;
		emitConnectionUpdate({
			connection: "close",
			lastDisconnect: { error: { output: { statusCode: 428 } } },
		});

		// Yield enough microtasks/timers for: the first (failing) reconnect
		// attempt, the 0ms backoff, and the second (succeeding) attempt.
		for (let i = 0; i < 5; i++) {
			await new Promise((resolve) => setTimeout(resolve, 0));
		}

		expect(await provider.getStatus()).toEqual({ status: "connecting" });
		expect(remainingSocketFailures).toBe(0);

		fakeSocket.user = { id: "5582999999999@s.whatsapp.net" };
		emitConnectionUpdate({ connection: "open" });

		expect(await provider.getStatus()).toEqual({
			status: "connected",
			phone: "5582999999999",
		});
	});

	it("does not auto-reconnect after a manual disconnect", async () => {
		const provider = new BaileysProvider(sessionPath, silentLogger());
		await provider.connect();
		fakeSocket.user = { id: "5582999999999@s.whatsapp.net" };
		emitConnectionUpdate({ connection: "open" });

		await provider.disconnect();
		emitConnectionUpdate({
			connection: "close",
			lastDisconnect: { error: { output: { statusCode: 428 } } },
		});

		await new Promise((resolve) => setTimeout(resolve, 0));
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(await provider.getStatus()).toEqual({ status: "disconnected" });
	});

	describe("message reporting", () => {
		const CONTACT = "5581988888888@s.whatsapp.net";
		const LID = "123456789012345@lid";
		let reported: WhatsAppMessage[];
		let logLines: string[];
		let provider: InstanceType<typeof BaileysProvider>;

		beforeEach(async () => {
			reported = [];
			logLines = [];
			provider = new BaileysProvider(
				sessionPath,
				createLogger({ write: (line) => logLines.push(line) }),
			);
			provider.onMessage((message) => reported.push(message));
			await provider.connect();
		});

		function upsert(
			key: { remoteJid: string; fromMe?: boolean; id?: string },
			message: Record<string, unknown>,
		) {
			handlers["messages.upsert"]?.({
				type: "notify",
				messages: [
					{
						key: { fromMe: false, id: "wa-in-1", ...key },
						messageTimestamp: 1_790_000_000,
						message,
					},
				],
			});
		}

		it("keeps the original timestamp of the message", () => {
			upsert({ remoteJid: CONTACT }, { conversation: "hi" });

			expect(reported[0]?.timestamp).toBe("2026-09-21T14:13:20.000Z");
		});

		it("ignores group messages, status broadcasts and newsletters", () => {
			for (const remoteJid of [
				"120363000000000000@g.us",
				"status@broadcast",
				"5581988888888@broadcast",
				"120363000000000000@newsletter",
			]) {
				upsert({ remoteJid }, { conversation: "hi" });
			}

			expect(reported).toEqual([]);
		});

		it.each([
			[{ extendedTextMessage: { text: "a link" } }, "text", "a link"],
			[{ audioMessage: {} }, "audio", null],
			[{ imageMessage: { caption: "look" } }, "image", "look"],
			[{ imageMessage: {} }, "image", null],
			[{ videoMessage: { caption: "clip" } }, "other", "clip"],
			[{ stickerMessage: {} }, "other", null],
			[
				{ ephemeralMessage: { message: { conversation: "vanishing" } } },
				"text",
				"vanishing",
			],
		] as const)("classifies %j as %s", (message, type, text) => {
			upsert({ remoteJid: CONTACT }, message);

			expect(reported).toMatchObject([{ type, text }]);
		});

		it.each([
			[{ protocolMessage: { type: 0 } }],
			[{ reactionMessage: { text: "+1" } }],
			[{ pollUpdateMessage: {} }],
			[{ senderKeyDistributionMessage: {}, messageContextInfo: {} }],
		])("ignores %j, which is not a message of its own", (message) => {
			upsert({ remoteJid: CONTACT }, message);

			expect(reported).toEqual([]);
		});

		it("reports a message the user sends from the phone", () => {
			upsert({ remoteJid: CONTACT, fromMe: true }, { conversation: "hi" });

			expect(reported).toMatchObject([
				{ phone: "5581988888888", direction: "outbound", origin: "phone" },
			]);
		});

		it("resolves a LID sender through the stanza's sender_pn", () => {
			handlers["CB:message"]?.({
				attrs: { from: LID, sender_pn: CONTACT },
			});

			upsert({ remoteJid: LID }, { conversation: "hi" });

			expect(reported).toMatchObject([{ phone: "5581988888888" }]);
		});

		it("resolves a LID recipient of a phone send through peer_recipient_pn, not the user's own number", () => {
			handlers["CB:message"]?.({
				attrs: {
					from: "999999999999999:3@lid",
					recipient: LID,
					sender_pn: "5582999999999@s.whatsapp.net",
					peer_recipient_pn: CONTACT,
				},
			});

			upsert({ remoteJid: LID, fromMe: true }, { conversation: "hi" });

			expect(reported).toMatchObject([{ phone: "5581988888888" }]);
		});

		it("resolves a LID the contact shared a phone number for", () => {
			handlers["lid-mapping.update"]?.({ lid: LID, pn: CONTACT });

			upsert({ remoteJid: LID }, { conversation: "hi" });

			expect(reported).toMatchObject([{ phone: "5581988888888" }]);
		});

		it("drops a message whose LID cannot be resolved, logging it without content", () => {
			upsert({ remoteJid: LID }, { conversation: "top secret" });

			expect(reported).toEqual([]);
			const log = logLines.join("");
			expect(log).toContain("MESSAGE_PHONE_UNRESOLVED");
			expect(log).not.toContain("top secret");
		});
	});
});
