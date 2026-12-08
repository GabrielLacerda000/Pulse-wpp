import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

export type OutboxEvent = {
	eventId: string;
	/** Kept apart from the body so that logging it needs no parsing. */
	messageId: string;
	/** The serialized webhook request body. */
	body: string;
};

/**
 * Webhook events Pulse has not accepted yet, kept on disk so they survive a
 * restart. Holds message content: the file is as sensitive as the session.
 */
export class WebhookOutbox {
	private readonly database: Database;

	constructor(path: string) {
		mkdirSync(dirname(resolve(path)), { recursive: true, mode: 0o700 });
		this.database = new Database(path);
		this.database.run(
			"CREATE TABLE IF NOT EXISTS outbox (event_id TEXT PRIMARY KEY, message_id TEXT NOT NULL, body TEXT NOT NULL)",
		);
	}

	add({ eventId, messageId, body }: OutboxEvent): void {
		this.database.run(
			"INSERT INTO outbox (event_id, message_id, body) VALUES (?, ?, ?)",
			[eventId, messageId, body],
		);
	}

	remove(eventId: string): void {
		this.database.run("DELETE FROM outbox WHERE event_id = ?", [eventId]);
	}

	/** Oldest first. */
	pending(): OutboxEvent[] {
		return this.database
			.query<OutboxEvent, []>(
				"SELECT event_id AS eventId, message_id AS messageId, body FROM outbox ORDER BY rowid",
			)
			.all();
	}

	close(): void {
		this.database.close();
	}
}
