import { Elysia, t } from "elysia";
import {
	InvalidPhoneError,
	MessageSendError,
	MessageSendUnconfirmedError,
	WhatsAppAuthRequiredError,
	WhatsAppNotConnectedError,
} from "../whatsapp/errors";
import type { WhatsAppMessageService } from "../whatsapp/services/WhatsAppMessageService";
import { errorEnvelope } from "./errors";

/** The format of the ids Baileys generates (generateMessageIDV2). */
const MESSAGE_ID_PATTERN = "^3EB0[0-9A-F]{18}$";

export function createMessagesPlugin(service: WhatsAppMessageService) {
	return new Elysia({ name: "messages" }).post(
		"/messages",
		async ({ body, set }) => {
			try {
				const { messageId } = await service.send(
					body.phone,
					body.message,
					body.messageId,
				);
				return { success: true, messageId };
			} catch (error) {
				if (error instanceof InvalidPhoneError) {
					set.status = 400;
					return errorEnvelope("INVALID_REQUEST", error.message);
				}
				if (error instanceof WhatsAppAuthRequiredError) {
					set.status = 401;
					return errorEnvelope("WHATSAPP_AUTH_REQUIRED", error.message);
				}
				if (error instanceof WhatsAppNotConnectedError) {
					set.status = 409;
					return errorEnvelope("WHATSAPP_NOT_CONNECTED", error.message);
				}
				if (error instanceof MessageSendError) {
					set.status = 502;
					return errorEnvelope("MESSAGE_SEND_FAILED", error.message);
				}
				if (error instanceof MessageSendUnconfirmedError) {
					set.status = 504;
					return errorEnvelope("MESSAGE_SEND_UNCONFIRMED", error.message);
				}
				throw error;
			}
		},
		{
			body: t.Object({
				phone: t.String(),
				message: t.String(),
				messageId: t.Optional(t.String({ pattern: MESSAGE_ID_PATTERN })),
			}),
		},
	);
}
