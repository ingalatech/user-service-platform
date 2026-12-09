CREATE TABLE `administrator_initial_invitation` (
	`id` integer PRIMARY KEY NOT NULL,
	`state` text NOT NULL,
	`invitation_id` text NOT NULL,
	`claim_token` text,
	`claim_expires_at` integer,
	`created_at` integer NOT NULL,
	`completed_at` integer,
	CONSTRAINT "administrator_initial_invitation_singleton_id" CHECK("administrator_initial_invitation"."id" = 1)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `administrator_initial_invitation_invitation_id_unique` ON `administrator_initial_invitation` (`invitation_id`);