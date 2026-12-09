import { describe, expect, it } from "bun:test";
import { decodeMessageNode } from "@whiskeysockets/baileys/lib/Utils/decode-wa-message";

/**
 * Pins down the assumption BaileysProvider's LID resolution rests on, using
 * the real decoder of the installed Baileys: the decoded key of a LID chat
 * keeps the LID as remoteJid and carries the phone number in remoteJidAlt.
 * A failure here after an upgrade means that resolution needs revisiting.
 */
describe("pinned Baileys LID decoding", () => {
	it("decodes a LID sender's stanza into a key with the phone number in remoteJidAlt", () => {
		const { fullMessage } = decodeMessageNode(
			{
				tag: "message",
				attrs: {
					id: "wa-in-1",
					from: "123456789012345@lid",
					sender_pn: "5581988888888@s.whatsapp.net",
					t: "1790000000",
				},
			},
			"5582999999999@s.whatsapp.net",
			"999999999999999@lid",
		);

		expect(fullMessage.key.remoteJid).toBe("123456789012345@lid");
		expect(fullMessage.key.remoteJidAlt).toBe("5581988888888@s.whatsapp.net");
	});
});
