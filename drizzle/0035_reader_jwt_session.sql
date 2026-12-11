CREATE TABLE `reader_jwt_session` (
	`session_id` text PRIMARY KEY NOT NULL,
	`renewal_digest` text NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `session`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `reader_jwt_session_renewal_digest_unique` ON `reader_jwt_session` (`renewal_digest`);--> statement-breakpoint
CREATE INDEX `reader_jwt_session_expiry_idx` ON `reader_jwt_session` (`expires_at`);