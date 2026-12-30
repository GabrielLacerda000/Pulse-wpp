import type {
	SendMessageResult,
	WhatsAppMessage,
	WhatsAppMessageListener,
	WhatsAppProvider,
	WhatsAppStatus,
	WhatsAppStatusInfo,
} from "./WhatsAppProvider";

const FAKE_PHONE = "5582999999999";

/**
 * In-memory provider with no network/session dependency (PRD §25, GUIDELINES
 * §17). Used both as the default provider today and as the test double for
 * higher layers. `connect()` mirrors what a real provider does when it needs
 * fresh auth: it goes straight to `qr_required`. Reaching `connected`
 * requires `simulateQrScanned()`, standing in for the scan event a real
 * provider would receive from WhatsApp. Once paired (or when built with
 * `persistedSession`), connect() goes straight to `connected`.
 */
export class FakeProvider implements WhatsAppProvider {
	private status: WhatsAppStatus = "disconnected";
	private qrCode: string | null = null;
	private readonly messageListeners: WhatsAppMessageListener[] = [];
	private paired: boolean;
	private sendsUnconfirmed = false;

	constructor({ persistedSession = false } = {}) {
		this.paired = persistedSession;
	}

	async hasPersistedSession(): Promise<boolean> {
		return this.paired;
	}

	async connect(): Promise<void> {
		this.status = "connecting";
		this.qrCode = null;
		await Promise.resolve();
		if (this.paired) {
			this.status = "connected";
			return;
		}
		this.qrCode = `fake-qr-${Date.now()}`;
		this.status = "qr_required";
	}

	async disconnect(): Promise<void> {
		this.status = "disconnected";
		this.qrCode = null;
	}

	async getStatus(): Promise<WhatsAppStatusInfo> {
		if (this.status === "connected") {
			return { status: this.status, phone: FAKE_PHONE };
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
		messageId = `fake-message-${crypto.randomUUID()}`,
	): Promise<SendMessageResult> {
		if (this.status !== "connected") {
			return { success: false, error: "WhatsApp is not connected." };
		}
		if (this.sendsUnconfirmed) {
			return {
				success: false,
				error: "Message delivery could not be confirmed.",
				unconfirmed: true,
			};
		}
		this.emitMessage({
			messageId,
			phone,
			direction: "outbound",
			origin: "gatewayApi",
			type: "text",
			text: message,
		});
		return { success: true, messageId };
	}

	/** Stands in for a message a contact sends to the connected number. */
	simulateIncomingMessage({
		phone,
		text = null,
		type = "text",
	}: {
		phone: string;
		text?: string | null;
		type?: WhatsAppMessage["type"];
	}): void {
		this.emitMessage({
			messageId: `fake-message-${crypto.randomUUID()}`,
			phone,
			direction: "inbound",
			origin: "phone",
			type,
			text,
		});
	}

	private emitMessage(message: Omit<WhatsAppMessage, "timestamp">): void {
		const timestamp = new Date().toISOString();
		for (const listener of this.messageListeners) {
			listener({ ...message, timestamp });
		}
	}

	/** Stands in for sends whose outcome the provider cannot tell. */
	simulateUnconfirmedSends(): void {
		this.sendsUnconfirmed = true;
	}

	simulateQrScanned(): void {
		if (this.status !== "qr_required") {
			return;
		}
		this.status = "connected";
		this.qrCode = null;
		this.paired = true;
	}

	/**
	 * Stands in for a real logout event from WhatsApp (PRD §30) — a terminal
	 * state distinct from a transient disconnect, requiring a fresh QR scan.
	 */
	simulateLogout(): void {
		this.status = "logged_out";
		this.qrCode = null;
		this.paired = false;
	}
}
