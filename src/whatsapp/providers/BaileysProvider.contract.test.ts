import { mock } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeMessageContent } from "@whiskeysockets/baileys/lib/Utils/messages";
import { createLogger } from "../../logger";
import { runWhatsAppProviderContract } from "./WhatsAppProvider.contract";

type ConnectionUpdate = {
	qr?: string;
	connection?: "open" | "connecting" | "close";
	lastDisconnect?: { error: unknown };
};

type FakeSocket = {
	ev: { on: (event: string, handler: (payload: unknown) => void) => void };
	ws: { on: (event: string, handler: (node: unknown) => void) => void };
	user: { id: string } | undefined;
	sendMessage: (
		jid: string,
		content: { text: string },
		options: { messageId: string },
	) => Promise<{ key: { id: string } } | undefined>;
	onWhatsApp: (
		...phoneNumber: string[]
	) => Promise<{ jid: string; exists: boolean }[] | undefined>;
	end: (error: Error | undefined) => void;
};

let fakeSocket: FakeSocket;
let handlers: Record<string, (payload: unknown) => void>;

function emitConnectionUpdate(update: ConnectionUpdate) {
	handlers["connection.update"]?.(update);
}

mock.module("@whiskeysockets/baileys", () => ({
	__esModule: true,
	default: () => fakeSocket,
	normalizeMessageContent,
	generateMessageIDV2: () => "wa-contract-message",
	DisconnectReason: { loggedOut: 401 },
	fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 0] }),
	useMultiFileAuthState: async () => ({
		state: { creds: {}, keys: {} },
		saveCreds: async () => {},
	}),
}));

const { BaileysProvider } = await import("./BaileysProvider");

function silentLogger() {
	return createLogger({ write: () => {} });
}

function emitUpsert(
	remoteJid: string,
	fromMe: boolean,
	id: string,
	text: string,
) {
	handlers["messages.upsert"]?.({
		type: "notify",
		messages: [
			{
				key: { remoteJid, fromMe, id },
				messageTimestamp: 1_790_000_000,
				message: { conversation: text },
			},
		],
	});
}

runWhatsAppProviderContract("BaileysProvider", async () => {
	const sessionPath = await mkdtemp(join(tmpdir(), "pulse-wpp-contract-"));
	handlers = {};
	fakeSocket = {
		ev: {
			on: (event, handler) => {
				handlers[event] = handler;
			},
		},
		ws: { on: () => {} },
		user: undefined,
		sendMessage: async (jid, content, { messageId }) => {
			// Like the real socket, echo our own send back as an upsert.
			setTimeout(() => emitUpsert(jid, true, messageId, content.text), 0);
			return { key: { id: messageId } };
		},
		onWhatsApp: async (phoneNumber) => [
			{ jid: `${phoneNumber}@s.whatsapp.net`, exists: true },
		],
		end: () => {},
	};

	const provider = new BaileysProvider(sessionPath, silentLogger());

	return {
		provider,
		reachQrRequired: async () => {
			await provider.connect();
			emitConnectionUpdate({ qr: "contract-qr-data" });
		},
		reachConnected: async () => {
			await provider.connect();
			fakeSocket.user = { id: "5582999999999@s.whatsapp.net" };
			emitConnectionUpdate({ connection: "open" });
		},
		makeSendsUnconfirmed: () => {
			fakeSocket.sendMessage = async () => {
				throw new Error("Timed Out");
			};
		},
		receiveTextMessage: async (phone, text) => {
			emitUpsert(`${phone}@s.whatsapp.net`, false, "wa-inbound-1", text);
		},
		teardown: async () => {
			await rm(sessionPath, { recursive: true, force: true });
		},
	};
});
