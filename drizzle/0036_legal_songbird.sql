CREATE TABLE `google_redirect_code` (
	`id` text PRIMARY KEY NOT NULL,
	`consumer_origin` text NOT NULL,
	`verifier_digest` text NOT NULL,
	`code_digest` text,
	`session_id` text,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `session`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `google_redirect_code_code_digest_unique` ON `google_redirect_code` (`code_digest`);--> statement-breakpoint
CREATE INDEX `google_redirect_code_expiry_idx` ON `google_redirect_code` (`expires_at`);