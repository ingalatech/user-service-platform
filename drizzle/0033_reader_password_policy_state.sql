-- One logical Reader policy projection over the legacy write tables.
-- Keep this view read-only: Worker 69587f3 and newer Workers continue writing
-- only password_policy_override/password_policy_generation during this
-- compatibility window. Do not add mirror triggers here.
CREATE VIEW `reader_password_policy_state` AS
SELECT 1 AS `id`,
       `password_policy_override`.`policy_json` AS `policy_json`,
       COALESCE(`password_policy_generation`.`revision`, `password_policy_override`.`revision`, 0) AS `revision`
FROM (SELECT 1 AS id) AS `singleton`
LEFT JOIN `password_policy_override` ON `password_policy_override`.`id` = 1
LEFT JOIN `password_policy_generation` ON `password_policy_generation`.`id` = 1;
