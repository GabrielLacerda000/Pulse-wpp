export type WhatsAppStatus =
	| "disconnected"
	| "connecting"
	| "qr_required"
	| "connected"
	| "logged_out";

export type WhatsAppStatusInfo = {
	status: WhatsAppStatus;
	phone?: string;
};

export type SendMessageResult =
	| { success: true; messageId: string }
	| {
			success: false;
			error: string;
			/**
			 * Set when the message was handed to WhatsApp and may have gone out.
			 * Without it, the message certainly did not.
			 */
			unconfirmed?: true;
	  };

/**
 * A direct (one-to-one) WhatsApp message the provider saw, in either
 * direction. Group messages and status broadcasts are never reported.
 */
export type WhatsAppMessage = {
	messageId: string;
	/** The contact's number: country code and digits only. */
	phone: string;
	direction: "inbound" | "outbound";
	/** "gatewayApi" only for messages sent with `sendMessage()`. */
	origin: "gatewayApi" | "phone";
	type: "text" | "audio" | "image" | "other";
	/** The text, or the caption of a media message; null when there is none. */
	text: string | null;
	/** When WhatsApp says the message was sent (ISO 8601, UTC). */
	timestamp: string;
};

export type WhatsAppMessageListener = (message: WhatsAppMessage) => void;

/**
 * Contract every WhatsApp integration must follow (PRD §5.2). The rest of
 * the application depends on this interface, never on a concrete provider.
 */
export interface WhatsAppProvider {
	connect(): Promise<void>;
	/** Whether connect() would resume an earlier pairing, with no QR scan. */
	hasPersistedSession(): Promise<boolean>;
	disconnect(): Promise<void>;
	getStatus(): Promise<WhatsAppStatusInfo>;
	getQrCode(): Promise<string | null>;
	/** `messageId` is used as the message's id; one is generated without it. */
	sendMessage(
		phone: string,
		message: string,
		messageId?: string,
	): Promise<SendMessageResult>;
	onMessage(listener: WhatsAppMessageListener): void;
}
