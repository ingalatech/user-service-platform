CREATE TABLE `reader_google_redirect_attempt` (
	`state_digest` text PRIMARY KEY NOT NULL,
	`nonce` text NOT NULL,
	`verifier` text NOT NULL,
	`browser_digest` text NOT NULL,
	`consumer_origin` text NOT NULL,
	`completion_url` text NOT NULL,
	`expires_at` integer NOT NULL,
	`consumed_at` integer
);
--> statement-breakpoint
CREATE INDEX `reader_google_redirect_attempt_expiry_idx` ON `reader_google_redirect_attempt` (`expires_at`);