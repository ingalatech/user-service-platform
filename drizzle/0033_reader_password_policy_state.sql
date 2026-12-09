CREATE TABLE `reader_password_policy_state` (
	`id` integer PRIMARY KEY NOT NULL,
	`policy_json` text,
	`revision` integer NOT NULL,
	CONSTRAINT "reader_password_policy_state_singleton_id" CHECK("reader_password_policy_state"."id" = 1)
);
--> statement-breakpoint
INSERT INTO `reader_password_policy_state` (`id`, `policy_json`, `revision`)
SELECT 1, `password_policy_override`.`policy_json`,
       COALESCE(`password_policy_generation`.`revision`, `password_policy_override`.`revision`, 0)
FROM (SELECT 1) AS seed
LEFT JOIN `password_policy_override` ON `password_policy_override`.`id` = 1
LEFT JOIN `password_policy_generation` ON `password_policy_generation`.`id` = 1;
--> statement-breakpoint
CREATE TRIGGER `reader_password_policy_override_insert`
AFTER INSERT ON `password_policy_override`
BEGIN
  UPDATE `reader_password_policy_state`
  SET `policy_json` = NEW.`policy_json`,
      `revision` = COALESCE((SELECT `revision` FROM `password_policy_generation` WHERE `id` = 1), NEW.`revision`)
  WHERE `id` = 1;
END;
--> statement-breakpoint
CREATE TRIGGER `reader_password_policy_override_update`
AFTER UPDATE ON `password_policy_override`
BEGIN
  UPDATE `reader_password_policy_state`
  SET `policy_json` = NEW.`policy_json`,
      `revision` = COALESCE((SELECT `revision` FROM `password_policy_generation` WHERE `id` = 1), NEW.`revision`)
  WHERE `id` = 1;
END;
--> statement-breakpoint
CREATE TRIGGER `reader_password_policy_override_delete`
AFTER DELETE ON `password_policy_override`
BEGIN
  UPDATE `reader_password_policy_state`
  SET `policy_json` = NULL,
      `revision` = COALESCE((SELECT `revision` FROM `password_policy_generation` WHERE `id` = 1), `revision`)
  WHERE `id` = 1;
END;
--> statement-breakpoint
CREATE TRIGGER `reader_password_policy_generation_insert`
AFTER INSERT ON `password_policy_generation`
BEGIN
  UPDATE `reader_password_policy_state`
  SET `revision` = NEW.`revision`
  WHERE `id` = 1;
END;
--> statement-breakpoint
CREATE TRIGGER `reader_password_policy_generation_update`
AFTER UPDATE ON `password_policy_generation`
BEGIN
  UPDATE `reader_password_policy_state`
  SET `revision` = NEW.`revision`
  WHERE `id` = 1;
END;
