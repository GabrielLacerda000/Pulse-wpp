import { mkdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import makeWASocket, {
	type ConnectionState,
	DisconnectReason,
	fetchLatestBaileysVersion,
	generateMessageIDV2,
	normalizeMessageContent,
	useMultiFileAuthState,
	type WAMessage,
	type WASocket,
} from "@whiskeysockets/baileys";
import type { Logger } from "pino";
import type {
	SendMessageResult,
	WhatsAppMessage,
	WhatsAppMessageListener,
	WhatsAppProvider,
	WhatsAppStatus,
	WhatsAppStatusInfo,
} from "./WhatsAppProvider";

/** The attributes of a raw message stanza that LID resolution reads. */
type MessageStanza = {
	attrs: {
		from?: string;
		recipient?: string;
		sender_pn?: string;
		peer_recipient_pn?: string;
	};
};

/** "5582…:12@s.whatsapp.net" → "5582…": a phone number, or a LID's user. */
function extractJidUser(jid: string | undefined): string | undefined {
	if (!jid) {
		return undefined;
	}
	return jid.split(/[:@]/)[0];
}

function isLidJid(jid: string): boolean {
	return jid.endsWith("@lid");
}

function isDirectChatJid(jid: string): boolean {
	return jid.endsWith("@s.whatsapp.net") || isLidJid(jid);
}

function toJid(phone: string): string {
	return `${phone}@s.whatsapp.net`;
}

/**
 * Brazilian mobile numbers moved from 8 to 9 local digits, and some leads
 * are still stored under the old 8-digit form. onWhatsApp() resolves the
 * 9th-digit ambiguity server-side when it can, but a query for the bare
 * 8-digit string sometimes comes back with no match at all even though the
 * account exists under the 9-digit form — this reconstructs that variant
 * (country code 55 + 2-digit DDD + 8 local digits, 12 digits total) so
 * sendMessage() can retry it before giving up.
 */
function withBrazilianNinthDigit(phone: string): string | undefined {
	if (!/^55\d{10}$/.test(phone)) {
		return undefined;
	}
	return `${phone.slice(0, 4)}9${phone.slice(4)}`;
}

function getDisconnectStatusCode(error: unknown): number | undefined {
	if (error && typeof error === "object" && "output" in error) {
		const output = (error as { output?: { statusCode?: unknown } }).output;
		if (output && typeof output.statusCode === "number") {
			return output.statusCode;
		}
	}
	return undefined;
}

type MessageContent = Pick<WhatsAppMessage, "type" | "text">;

/** Payloads that act on other messages or on the session itself. */
const NON_MESSAGE_KEYS = new Set([
	"protocolMessage",
	"reactionMessage",
	"encReactionMessage",
	"pollUpdateMessage",
	"keepInChatMessage",
	"pinInChatMessage",
	"senderKeyDistributionMessage",
	"messageContextInfo",
]);

function readContent(
	message: WAMessage["message"],
): MessageContent | undefined {
	const content = normalizeMessageContent(message);
	if (!content) {
		return undefined;
	}
	const text = content.conversation || content.extendedTextMessage?.text;
	if (text) {
		return { type: "text", text };
	}
	if (content.audioMessage) {
		return { type: "audio", text: null };
	}
	if (content.imageMessage) {
		return { type: "image", text: content.imageMessage.caption || null };
	}
	if (Object.keys(content).every((key) => NON_MESSAGE_KEYS.has(key))) {
		return undefined;
	}
	const caption =
		content.videoMessage?.caption || content.documentMessage?.caption;
	return { type: "other", text: caption || null };
}

function toIsoTimestamp(timestamp: WAMessage["messageTimestamp"]): string {
	// Baileys hands over a number or a protobuf Long; both coerce to seconds.
	return new Date(Number(timestamp) * 1000).toISOString();
}

/**
 * Real WhatsApp connection via Baileys (PRD RF02-RF06). Baileys-specific
 * types and APIs must stay inside this module (GUIDELINES §5) — every other
 * layer depends only on `WhatsAppProvider`.
 */
export class BaileysProvider implements WhatsAppProvider {
	private status: WhatsAppStatus = "disconnected";
	private qrCode: string | null = null;
	private phone: string | undefined;
	private socket: WASocket | undefined;
	private disconnecting = false;
	private credsSaveQueue: Promise<void> = Promise.resolve();
	private sessionClearQueue: Promise<void> = Promise.resolve();
	private readonly messageListeners: WhatsAppMessageListener[] = [];
	/** Ids sent with sendMessage() whose echo has not come back yet. */
	private readonly pendingApiMessageIds = new Set<string>();
	/** LID user part to phone number, learned from what WhatsApp sends. */
	private readonly phonesByLid = new Map<string, string>();

	constructor(
		private readonly sessionPath: string,
		private readonly logger: Logger,
		private readonly reconnectDelayMs = 2000,
	) {}

	async connect(): Promise<void> {
		if (this.status === "connecting" || this.status === "connected") {
			return;
		}

		this.status = "connecting";
		this.qrCode = null;
		this.disconnecting = false;

		try {
			// A logout right before this connect() may still be clearing the
			// session directory on disk (rm() is fire-and-forget from the
			// "close" handler). Waiting for it here stops us from reading the
			// stale creds mid-delete, which WhatsApp would reject with another
			// immediate logout and a QR code that never appears.
			await this.sessionClearQueue;
			await mkdir(this.sessionPath, { recursive: true, mode: 0o700 });
			const { state, saveCreds } = await useMultiFileAuthState(
				this.sessionPath,
			);
			const { version } = await fetchLatestBaileysVersion();

			const baileysLogger = this.logger.child({ module: "baileys" });
			baileysLogger.level = "trace";

			const socket = makeWASocket({
				auth: state,
				version,
				logger: baileysLogger,
			});

			this.socket = socket;
			socket.ev.on("creds.update", () => {
				this.credsSaveQueue = this.credsSaveQueue
					.then(() => saveCreds())
					.catch((error) => {
						this.logger.error({ event: "PROVIDER_ERROR", error });
					});
			});
			socket.ev.on("connection.update", (update) =>
				this.handleConnectionUpdate(update),
			);
			// The decoded key of a LID chat carries the phone number in
			// remoteJidAlt (see BaileysProvider.lid.test.ts); the raw stanza and
			// the LID mapping events are extra sources that arrive earlier.
			socket.ws.on("CB:message", (node: MessageStanza) =>
				this.learnPhoneFromStanza(node),
			);
			socket.ev.on("lid-mapping.update", ({ lid, pn }) =>
				this.learnPhone(lid, pn),
			);
			// "notify" is live traffic; "append" carries our own API sends and
			// whatever arrived while offline. Both are reported.
			socket.ev.on("messages.upsert", ({ messages }) => {
				for (const message of messages) {
					this.handleMessage(message);
				}
			});
		} catch (error) {
			this.status = "disconnected";
			this.logger.error({ event: "PROVIDER_ERROR", error });
			throw error;
		}
	}

	/**
	 * Baileys writes creds.json before the QR is scanned too, so the file alone
	 * proves nothing: `me` is only filled in once pairing succeeds.
	 */
	async hasPersistedSession(): Promise<boolean> {
		try {
			const creds: unknown = JSON.parse(
				await readFile(join(this.sessionPath, "creds.json"), "utf8"),
			);
			return (
				typeof creds === "object" &&
				creds !== null &&
				"me" in creds &&
				Boolean(creds.me)
			);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
				// The error name only: a parse error can quote the credentials.
				this.logger.error({
					event: "PROVIDER_ERROR",
					error: error instanceof Error ? error.name : String(error),
				});
			}
			return false;
		}
	}

	/**
	 * Closes the local socket but keeps the paired session on disk, so a
	 * later connect() resumes without a QR scan. Only a "logged_out" event
	 * from WhatsApp itself (e.g. unlinked from the phone) clears the
	 * session — that is a distinct, terminal state from a plain disconnect.
	 */
	async disconnect(): Promise<void> {
		this.disconnecting = true;

		this.socket?.end(undefined);

		this.socket = undefined;
		this.status = "disconnected";
		this.qrCode = null;
		this.phone = undefined;
	}

	async getStatus(): Promise<WhatsAppStatusInfo> {
		if (this.status === "connected") {
			return { status: this.status, phone: this.phone };
		}
		return { status: this.status };
	}

	async getQrCode(): Promise<string | null> {
		return this.qrCode;
	}

	onMessage(listener: WhatsAppMessageListener): void {
		this.messageListeners.push(listener);
	}

	async sendMessage(
		phone: string,
		message: string,
		requestedMessageId?: string,
	): Promise<SendMessageResult> {
		if (this.status !== "connected" || !this.socket) {
			return { success: false, error: "WhatsApp is not connected." };
		}

		// Chosen before sending, so the echo on messages.upsert, which can
		// arrive at any point after the send starts, is recognised as ours.
		const messageId =
			requestedMessageId ?? generateMessageIDV2(this.socket.user?.id);
		let jid: string;

		try {
			// Baileys resolves sendMessage() as soon as the WhatsApp relay
			// server accepts the message, even for numbers with no WhatsApp
			// account — it still builds a Signal session and hands back a
			// messageId, but nothing ever reaches a real device. Checking
			// onWhatsApp() first catches that case explicitly instead of
			// silently reporting success.
			const results = await this.socket.onWhatsApp(phone);
			let match = results?.find((result) => result.exists);
			if (results && !match) {
				const ninthDigitVariant = withBrazilianNinthDigit(phone);
				const retryResults = ninthDigitVariant
					? await this.socket.onWhatsApp(ninthDigitVariant)
					: undefined;
				match = retryResults?.find((result) => result.exists);
				if (!match) {
					return {
						success: false,
						error: "Phone number is not registered on WhatsApp.",
					};
				}
			}

			// WhatsApp's own resolution of `phone` (via match.jid) is the
			// source of truth for the account's real JID — e.g. Brazilian
			// numbers can be registered under a JID with a different digit
			// count than the one supplied (the 9th-digit mobile prefix
			// ambiguity). Rebuilding the JID from the raw input instead would
			// target a nonexistent device: Baileys still accepts the send and
			// returns a messageId, but nothing is ever delivered.
			jid = match?.jid ?? toJid(phone);
		} catch (error) {
			this.logger.error({ event: "MESSAGE_SEND_FAILED", phone, error });
			return { success: false, error: "Failed to send message." };
		}

		// The connection may have closed during the lookup above.
		const socket = this.socket;
		if (!socket) {
			return { success: false, error: "WhatsApp is not connected." };
		}

		// From here on a failure does not prove the message stayed: Baileys can
		// throw after the bytes left, and emits no local echo when it does. The
		// id stays pending so that one arriving anyway is not taken for a
		// message typed on the phone.
		this.pendingApiMessageIds.add(messageId);
		const unconfirmed: SendMessageResult = {
			success: false,
			error: "Message delivery could not be confirmed.",
			unconfirmed: true,
		};
		try {
			const sent = await socket.sendMessage(
				jid,
				{ text: message },
				{ messageId },
			);
			if (!sent?.key.id) {
				this.logger.error({
					event: "MESSAGE_SEND_UNCONFIRMED",
					phone,
					messageId,
				});
				return unconfirmed;
			}
			return { success: true, messageId: sent.key.id };
		} catch (error) {
			this.logger.error({
				event: "MESSAGE_SEND_UNCONFIRMED",
				phone,
				messageId,
				error,
			});
			return unconfirmed;
		}
	}

	/**
	 * With `recipient` set the stanza is the user's own message, sent from
	 * another device: `sender_pn` is then the user, not the contact.
	 */
	private learnPhoneFromStanza({ attrs }: MessageStanza): void {
		if (attrs.recipient) {
			this.learnPhone(attrs.recipient, attrs.peer_recipient_pn);
		} else {
			this.learnPhone(attrs.from, attrs.sender_pn);
		}
	}

	private learnPhone(
		lid: string | undefined,
		phoneJid: string | undefined,
	): void {
		const lidUser = lid && isLidJid(lid) ? extractJidUser(lid) : undefined;
		const phone = extractJidUser(phoneJid);
		if (lidUser && phone) {
			this.phonesByLid.set(lidUser, phone);
		}
	}

	private handleMessage(message: WAMessage): void {
		const { remoteJid, fromMe, id } = message.key;
		// Only one-to-one chats: groups, status and newsletters use other
		// JID domains.
		if (!id || !remoteJid || !isDirectChatJid(remoteJid)) {
			return;
		}
		const content = readContent(message.message);
		if (!content) {
			return;
		}
		if (isLidJid(remoteJid)) {
			this.learnPhone(remoteJid, message.key.remoteJidAlt);
		}
		const user = extractJidUser(remoteJid);
		const phone = isLidJid(remoteJid) ? this.phonesByLid.get(user ?? "") : user;
		if (!phone) {
			this.logger.warn({ event: "MESSAGE_PHONE_UNRESOLVED", messageId: id });
			return;
		}

		const origin = this.pendingApiMessageIds.delete(id)
			? "gatewayApi"
			: "phone";
		const reported: WhatsAppMessage = {
			messageId: id,
			phone,
			direction: fromMe ? "outbound" : "inbound",
			origin,
			...content,
			timestamp: toIsoTimestamp(message.messageTimestamp),
		};
		for (const listener of this.messageListeners) {
			listener(reported);
		}
	}

	private handleConnectionUpdate(update: Partial<ConnectionState>): void {
		if (update.qr) {
			this.qrCode = update.qr;
			this.status = "qr_required";
			this.logger.info({ event: "QR_GENERATED" });
		}

		if (update.connection === "open") {
			this.qrCode = null;
			this.phone = extractJidUser(this.socket?.user?.id);
			this.status = "connected";
			this.logger.info({ event: "WHATSAPP_CONNECTED" });
		}

		if (update.connection === "close") {
			if (this.disconnecting) {
				return;
			}

			const loggedOut =
				getDisconnectStatusCode(update.lastDisconnect?.error) ===
				DisconnectReason.loggedOut;

			this.socket = undefined;
			this.qrCode = null;
			this.phone = undefined;

			if (loggedOut) {
				this.status = "logged_out";
				this.logger.info({ event: "WHATSAPP_LOGGED_OUT" });
				this.sessionClearQueue = this.clearSession().catch((clearError) => {
					this.logger.error({ event: "PROVIDER_ERROR", error: clearError });
				});
			} else {
				this.status = "disconnected";
				this.logger.info({ event: "WHATSAPP_DISCONNECTED" });
				// Runs detached from the "close" event handler; errors are
				// handled inside the loop itself (retry or give up while
				// disconnecting), so there is nothing left to reject with.
				void this.reconnectAfterTransientDisconnect();
			}
		}
	}

	/**
	 * PRD §30: a transient disconnect (network blip, socket close) must
	 * resume automatically from the persisted session, with no QR scan,
	 * retrying with a fixed delay until it succeeds or a manual
	 * disconnect() cancels it. The initial `Promise.resolve()` yield keeps
	 * this off the caller's stack so a synchronous status check right after
	 * the "close" event still observes "disconnected" before the reconnect
	 * attempt takes over.
	 */
	private async reconnectAfterTransientDisconnect(): Promise<void> {
		await Promise.resolve();

		while (!this.disconnecting && this.status === "disconnected") {
			this.logger.info({ event: "WHATSAPP_CONNECTING" });
			try {
				// Baileys closes the socket with `restartRequired` right after
				// a QR scan, before the async creds.json write it triggered
				// has hit disk. Reconnecting immediately re-reads auth state
				// from disk (see connect()) and would race that write, losing
				// the freshly-paired session and looping back to a new QR.
				await this.credsSaveQueue;
				await this.connect();
				return;
			} catch {
				// connect() already logged PROVIDER_ERROR for this attempt.
				if (this.disconnecting) {
					return;
				}
				await new Promise((resolve) =>
					setTimeout(resolve, this.reconnectDelayMs),
				);
			}
		}
	}

	/**
	 * A logged-out session accumulates thousands of loose prekey/session/
	 * app-state-sync files over its lifetime (Baileys never prunes them), so
	 * recursively deleting the whole directory in place can take minutes on
	 * Windows (antivirus real-time scanning touches every file). While that
	 * delete was still running, creds.json — the only file that actually
	 * marks the session as authenticated — was still on disk, so a retried
	 * connect() kept reading it and getting rejected as logged_out again
	 * instead of ever reaching a QR. Renaming the directory away is a single
	 * atomic, instant filesystem op regardless of file count: connect() sees
	 * an absent session immediately and starts a fresh one, while the slow
	 * bulk delete of the old (renamed-aside) directory runs in the
	 * background without racing the new session's files.
	 */
	private async clearSession(): Promise<void> {
		const stalePath = `${this.sessionPath}.stale-${Date.now()}`;
		try {
			await rename(this.sessionPath, stalePath);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				return;
			}
			throw error;
		}
		void rm(stalePath, { recursive: true, force: true }).catch((error) => {
			this.logger.error({ event: "PROVIDER_ERROR", error });
		});
	}
}
