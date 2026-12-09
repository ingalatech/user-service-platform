import type { D1Database } from '@cloudflare/workers-types';
import {
  AdminPasswordPolicyHistoryEntrySchema,
  type AdminPasswordPolicyEditRequest,
  type AdminPasswordPolicyHistory,
  type AdminPasswordPolicyResetPreview,
  type AdminPasswordPolicyResetResult,
  type AdminPasswordPolicySaveResult,
  type PasswordPolicy,
} from './contract.js';
import { readEffectivePasswordPolicy } from './password-policy.js';

const PasswordPolicyAuditMetadataSchema = AdminPasswordPolicyHistoryEntrySchema.omit({
  changedAt: true,
});

export type SaveAdminPasswordPolicyOutcome =
  | { readonly kind: 'success'; readonly value: AdminPasswordPolicySaveResult }
  | { readonly kind: 'precondition-required' }
  | { readonly kind: 'bad-request' }
  | { readonly kind: 'stale-revision' }
  | { readonly kind: 'internal-error' };

type SaveFailure = Exclude<SaveAdminPasswordPolicyOutcome, { readonly kind: 'success' }>['kind'];

function parseRevision(value: string | undefined): number | SaveFailure {
  if (value === undefined) return 'precondition-required';
  const match = /^"(0|[1-9][0-9]*)"$/.exec(value);
  if (match === null) return 'bad-request';
  const revision = Number(match[1]);
  return Number.isSafeInteger(revision) ? revision : 'bad-request';
}

function samePolicy(left: PasswordPolicy, right: PasswordPolicy): boolean {
  return (
    left.minLength === right.minLength &&
    left.maxLength === right.maxLength &&
    left.minUppercase === right.minUppercase &&
    left.minLowercase === right.minLowercase &&
    left.minDigits === right.minDigits &&
    left.minSymbols === right.minSymbols
  );
}

export async function saveAdminPasswordPolicy(input: {
  readonly db: D1Database;
  readonly deploymentPolicy: PasswordPolicy;
  readonly administrator: { readonly id: string; readonly name: string; readonly email: string };
  readonly policy: AdminPasswordPolicyEditRequest;
  readonly ifMatch: string | undefined;
  readonly requestId: string;
}): Promise<SaveAdminPasswordPolicyOutcome> {
  const expectedRevision = parseRevision(input.ifMatch);
  if (typeof expectedRevision !== 'number') return { kind: expectedRevision };

  let current: Awaited<ReturnType<typeof readEffectivePasswordPolicy>>;
  try {
    current = await readEffectivePasswordPolicy(input.db, input.deploymentPolicy);
  } catch {
    return { kind: 'internal-error' };
  }
  if (expectedRevision !== current.revision) return { kind: 'stale-revision' };
  if (samePolicy(current.policy, input.policy)) {
    return {
      kind: 'success',
      value: { ...current, changed: false },
    };
  }

  const nextRevision = current.revision + 1;
  const mutationToken = crypto.randomUUID();
  const occurredAt = Date.now();
  const metadata = JSON.stringify({
    actor: input.administrator,
    previousPolicy: current.policy,
    policy: input.policy,
    revision: nextRevision,
  });
  const policyJson = JSON.stringify(input.policy);
  const auditEventId = crypto.randomUUID();
  const advanceGeneration =
    current.revision === 0
      ? input.db
          .prepare(
            `INSERT INTO password_policy_generation (id, revision, mutation_token)
             SELECT 1, ?, ?
             WHERE NOT EXISTS (SELECT 1 FROM password_policy_override WHERE id = 1)
             ON CONFLICT(id) DO NOTHING`,
          )
          .bind(nextRevision, mutationToken)
      : input.db
          .prepare(
            `UPDATE password_policy_generation
             SET revision = ?, mutation_token = ?
             WHERE id = 1 AND revision = ? AND ${current.source === 'database' ? 'EXISTS (SELECT 1 FROM password_policy_override WHERE id = 1 AND revision = ? AND policy_json IS NOT NULL)' : 'NOT EXISTS (SELECT 1 FROM password_policy_override WHERE id = 1)'}`,
          )
          .bind(
            nextRevision,
            mutationToken,
            current.revision,
            ...(current.source === 'database' ? [current.revision] : []),
          );
  const overrideMutation =
    current.source === 'database'
      ? input.db
          .prepare(
            `UPDATE password_policy_override
             SET policy_json = ?, revision = ?, mutation_token = ?
             WHERE id = 1 AND revision = ? AND EXISTS (
               SELECT 1 FROM password_policy_generation
               WHERE id = 1 AND revision = ? AND mutation_token = ?
             )`,
          )
          .bind(
            policyJson,
            nextRevision,
            mutationToken,
            current.revision,
            nextRevision,
            mutationToken,
          )
      : input.db
          .prepare(
            `INSERT INTO password_policy_override (id, policy_json, revision, mutation_token)
             SELECT 1, ?, ?, ?
             WHERE EXISTS (
               SELECT 1 FROM password_policy_generation
               WHERE id = 1 AND revision = ? AND mutation_token = ?
             )
             ON CONFLICT(id) DO NOTHING`,
          )
          .bind(policyJson, nextRevision, mutationToken, nextRevision, mutationToken);
  const audit = input.db
    .prepare(
      `INSERT INTO identity_event
       (id, version, type, occurred_at, actor_realm, actor_id, subject_realm, subject_id,
        result, request_id, problem_code, metadata)
       SELECT ?, 1, 'admin-password-policy-updated', ?, 'administrator', ?, 'deployment',
              'password-policy', 'success', ?, NULL, ?
        WHERE EXISTS (
          SELECT 1 FROM password_policy_generation
          WHERE id = 1 AND revision = ? AND mutation_token = ?
        ) AND EXISTS (
          SELECT 1 FROM password_policy_override
          WHERE id = 1 AND revision = ? AND mutation_token = ?
       )`,
    )
    .bind(
      auditEventId,
      occurredAt,
      input.administrator.id,
      input.requestId,
      metadata,
      nextRevision,
      mutationToken,
      nextRevision,
      mutationToken,
    );

  try {
    await input.db.batch([advanceGeneration, overrideMutation, audit]);
    const committed = await input.db
      .prepare(
        `SELECT 1 AS committed FROM password_policy_generation
         JOIN password_policy_override ON password_policy_override.id = 1
         JOIN identity_event ON identity_event.request_id = ?
         WHERE password_policy_generation.id = 1
           AND password_policy_generation.revision = ?
           AND password_policy_generation.mutation_token = ?
           AND password_policy_override.revision = ?
           AND password_policy_override.mutation_token = ?
           AND password_policy_override.policy_json = ?
           AND identity_event.type = 'admin-password-policy-updated'`,
      )
      .bind(input.requestId, nextRevision, mutationToken, nextRevision, mutationToken, policyJson)
      .first<{ committed: number }>();
    if (committed === null) return { kind: 'stale-revision' };
  } catch {
    return { kind: 'internal-error' };
  }

  return {
    kind: 'success',
    value: {
      policy: input.policy,
      source: 'database',
      revision: nextRevision,
      changed: true,
    },
  };
}

export type ReadAdminPasswordPolicyResetPreviewOutcome =
  | {
      readonly kind: 'success';
      readonly value: AdminPasswordPolicyResetPreview;
      readonly etag: string;
    }
  | { readonly kind: 'not-overridden' }
  | { readonly kind: 'internal-error' };

export function passwordPolicyResetETag(revision: number, policy: PasswordPolicy): string {
  const values = [
    policy.minLength,
    policy.maxLength,
    policy.minUppercase,
    policy.minLowercase,
    policy.minDigits,
    policy.minSymbols,
  ];
  return `"reset-${String(revision)}-${values.join('-')}"`;
}

export async function readAdminPasswordPolicyResetPreview(input: {
  readonly db: D1Database;
  readonly deploymentPolicy: PasswordPolicy;
}): Promise<ReadAdminPasswordPolicyResetPreviewOutcome> {
  try {
    const current = await readEffectivePasswordPolicy(input.db, input.deploymentPolicy);
    if (current.source !== 'database') return { kind: 'not-overridden' };
    return {
      kind: 'success',
      value: {
        deploymentPolicy: input.deploymentPolicy,
        revision: current.revision,
      },
      etag: passwordPolicyResetETag(current.revision, input.deploymentPolicy),
    };
  } catch {
    return { kind: 'internal-error' };
  }
}

export type ResetAdminPasswordPolicyOutcome =
  | { readonly kind: 'success'; readonly value: AdminPasswordPolicyResetResult }
  | { readonly kind: 'precondition-required' }
  | { readonly kind: 'stale-revision' }
  | { readonly kind: 'internal-error' };

export async function resetAdminPasswordPolicy(input: {
  readonly db: D1Database;
  readonly deploymentPolicy: PasswordPolicy;
  readonly administrator: { readonly id: string; readonly name: string; readonly email: string };
  readonly ifMatch: string | undefined;
  readonly requestId: string;
}): Promise<ResetAdminPasswordPolicyOutcome> {
  if (input.ifMatch === undefined) return { kind: 'precondition-required' };

  let current: Awaited<ReturnType<typeof readEffectivePasswordPolicy>>;
  try {
    current = await readEffectivePasswordPolicy(input.db, input.deploymentPolicy);
  } catch {
    return { kind: 'internal-error' };
  }
  if (
    current.source !== 'database' ||
    input.ifMatch !== passwordPolicyResetETag(current.revision, input.deploymentPolicy)
  ) {
    return { kind: 'stale-revision' };
  }
  const nextRevision = current.revision + 1;
  if (!Number.isSafeInteger(nextRevision)) return { kind: 'internal-error' };

  const mutationToken = crypto.randomUUID();
  const metadata = JSON.stringify({
    actor: input.administrator,
    previousPolicy: current.policy,
    policy: input.deploymentPolicy,
    revision: nextRevision,
  });
  const auditEventId = crypto.randomUUID();
  const advanceGeneration = input.db
    .prepare(
      `UPDATE password_policy_generation
       SET revision = ?, mutation_token = ?
       WHERE id = 1 AND revision = ? AND EXISTS (
         SELECT 1 FROM password_policy_override
         WHERE id = 1 AND revision = ? AND policy_json IS NOT NULL
       )`,
    )
    .bind(nextRevision, mutationToken, current.revision, current.revision);
  const removeOverride = input.db
    .prepare(
      `DELETE FROM password_policy_override
       WHERE id = 1 AND revision = ? AND EXISTS (
         SELECT 1 FROM password_policy_generation
         WHERE id = 1 AND revision = ? AND mutation_token = ?
       )`,
    )
    .bind(current.revision, nextRevision, mutationToken);
  const audit = input.db
    .prepare(
      `INSERT INTO identity_event
       (id, version, type, occurred_at, actor_realm, actor_id, subject_realm, subject_id,
        result, request_id, problem_code, metadata)
       SELECT ?, 1, 'admin-password-policy-reset', ?, 'administrator', ?, 'deployment',
              'password-policy', 'success', ?, NULL, ?
        WHERE EXISTS (
          SELECT 1 FROM password_policy_generation
          WHERE id = 1 AND revision = ? AND mutation_token = ?
        ) AND NOT EXISTS (
          SELECT 1 FROM password_policy_override WHERE id = 1
        )`,
    )
    .bind(
      auditEventId,
      Date.now(),
      input.administrator.id,
      input.requestId,
      metadata,
      nextRevision,
      mutationToken,
    );

  try {
    await input.db.batch([advanceGeneration, removeOverride, audit]);
    const committed = await input.db
      .prepare(
        `SELECT 1 AS committed FROM password_policy_generation
         JOIN identity_event ON identity_event.request_id = ?
         WHERE password_policy_generation.id = 1
           AND password_policy_generation.revision = ?
           AND password_policy_generation.mutation_token = ?
           AND identity_event.type = 'admin-password-policy-reset'
           AND NOT EXISTS (SELECT 1 FROM password_policy_override WHERE id = 1)`,
      )
      .bind(input.requestId, nextRevision, mutationToken)
      .first<{ committed: number }>();
    if (committed === null) return { kind: 'stale-revision' };
  } catch {
    return { kind: 'internal-error' };
  }

  return {
    kind: 'success',
    value: {
      policy: input.deploymentPolicy,
      source: 'deployment',
      revision: nextRevision,
      changed: true,
    },
  };
}

export async function readAdminPasswordPolicyHistory(
  db: D1Database,
): Promise<AdminPasswordPolicyHistory> {
  const rows = await db
    .prepare(
      `SELECT actor_id, occurred_at, metadata
       FROM identity_event
       WHERE type IN ('admin-password-policy-updated', 'admin-password-policy-reset') AND version = 1
         AND actor_realm = 'administrator' AND result = 'success'
       ORDER BY occurred_at DESC, id DESC`,
    )
    .all<{ actor_id: string; occurred_at: number; metadata: string | null }>();
  const items = rows.results.map((row) => {
    if (row.metadata === null) throw new Error('Password policy audit metadata is missing.');
    const metadata: unknown = JSON.parse(row.metadata);
    const parsedMetadata = PasswordPolicyAuditMetadataSchema.parse(metadata);
    const entry = AdminPasswordPolicyHistoryEntrySchema.parse({
      actor: parsedMetadata.actor,
      changedAt: new Date(row.occurred_at).toISOString(),
      previousPolicy: parsedMetadata.previousPolicy,
      policy: parsedMetadata.policy,
      revision: parsedMetadata.revision,
    });
    if (entry.actor.id !== row.actor_id) throw new Error('Password policy actor does not match.');
    return entry;
  });
  return { items };
}
