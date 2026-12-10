import type { D1Database } from '@cloudflare/workers-types';
import { hashPassword } from 'better-auth/crypto';
import { ADMINISTRATOR_PASSWORD_POLICY } from './admin-password-policy-rules.js';
import type { FirstAdministratorCreate, FirstAdministratorCreated } from './contract.js';
import type { IdentityRuntime } from './identity-runtime.js';
import { evaluatePasswordPolicy, type PasswordPolicyViolation } from './password-policy.js';
import { digestVerificationToken } from './verification-token.js';

// Direct one-time creation of the first Administrator (ticket #365). The
// operator executing the bootstrap is the account holder: they confirm the
// environment and their own mailbox in the CLI and choose the definitive
// password there. That confirmation is an administrative email attestation
// recorded in the audit event below; it is not mailbox verification, mints
// no verification token, and does not relax verification or login rules for
// any other account. Creation runs only in the Administrator realm with the
// fixed Administrator password policy and the ordinary credential storage.
//
// Account, credential, audit and closure of the one-time bootstrap commit in
// a single D1 batch. Any existing Administrator (even disabled), a completed
// bootstrap, or incompatible legacy signals reject the operation, so retries,
// key rotation, rollback and later account deletion never reopen it. A still
// pending initial invitation from the retired Access flow is cancelled in
// the same batch and can no longer compete with this creation.
export type CreateFirstAdministratorOutcome =
  | { readonly kind: 'created'; readonly value: FirstAdministratorCreated }
  | { readonly kind: 'already-initialized' }
  | { readonly kind: 'conflicting-legacy-state' }
  | { readonly kind: 'password-policy-violation'; readonly failure: PasswordPolicyViolation }
  | { readonly kind: 'password-confirmation-mismatch' }
  | { readonly kind: 'email-password-disabled' }
  | { readonly kind: 'internal-error' };

// Opaque service actor for the audit event. It identifies the shared service
// operation, never a person and never key material.
const SERVICE_ACTOR_DIGEST_SOURCE = 'service-key-first-administrator';

interface InitialInvitationState {
  readonly state: string;
  readonly invitation_id: string;
}

async function hasIncompatibleLegacySignals(db: D1Database): Promise<boolean> {
  const [attempt, guard] = await Promise.all([
    db.prepare('SELECT user_id FROM admin_bootstrap_attempt LIMIT 1').first(),
    db
      .prepare('SELECT owner_nonce FROM admin_bootstrap_guard WHERE id = 1')
      .first<{ owner_nonce: string }>(),
  ]);
  if (attempt !== null) return true;
  // The initial-invitation flow closed the legacy guard under this nonce;
  // any other guard shape belongs to the retired anonymous bootstrap.
  return guard !== null && guard.owner_nonce !== 'initial-invitation-closed';
}

export async function createFirstAdministratorWithServiceKey(input: {
  readonly db: D1Database;
  readonly runtime: IdentityRuntime;
  readonly body: FirstAdministratorCreate;
  readonly requestId: string;
}): Promise<CreateFirstAdministratorOutcome> {
  try {
    if (!input.runtime.authPolicy.emailPasswordEnabled) {
      return { kind: 'email-password-disabled' };
    }
    if (input.body.password !== input.body.passwordConfirmation) {
      return { kind: 'password-confirmation-mismatch' };
    }
    const policyResult = evaluatePasswordPolicy(input.body.password, ADMINISTRATOR_PASSWORD_POLICY);
    if (!policyResult.valid) {
      return {
        kind: 'password-policy-violation',
        failure: {
          failedRules: policyResult.failedRules,
          passwordPolicy: ADMINISTRATOR_PASSWORD_POLICY,
        },
      };
    }

    const initial = await input.db
      .prepare('SELECT state, invitation_id FROM administrator_initial_invitation WHERE id = 1')
      .first<InitialInvitationState>();
    if (initial?.state === 'completed') return { kind: 'already-initialized' };
    const existingAdministrator = await input.db
      .prepare('SELECT id FROM admin_user LIMIT 1')
      .first();
    if (existingAdministrator !== null) return { kind: 'already-initialized' };
    if (await hasIncompatibleLegacySignals(input.db)) {
      return { kind: 'conflicting-legacy-state' };
    }
    if (initial?.state === 'pending') {
      const invitation = await input.db
        .prepare('SELECT state FROM administrator_invitation WHERE id = ?')
        .bind(initial.invitation_id)
        .first<{ state: string }>();
      // An accepted invitation without a completed bootstrap or an
      // Administrator is contradictory state from the previous flow.
      if (invitation === null || invitation.state === 'accepted') {
        return { kind: 'conflicting-legacy-state' };
      }
    } else if (initial !== null) {
      return { kind: 'conflicting-legacy-state' };
    }

    const nowMs = Date.now();
    const nowSeconds = Math.floor(nowMs / 1_000);
    // Better Auth resolves sign-in with a lowercased exact lookup, so the
    // canonical lowercase address is what must be persisted and returned.
    const email = input.body.email.trim().normalize('NFC').toLowerCase();
    const userId = crypto.randomUUID();
    const accountId = crypto.randomUUID();
    const eventId = crypto.randomUUID();
    const password = await hashPassword(input.body.password);
    const serviceActorId = await digestVerificationToken(SERVICE_ACTOR_DIGEST_SOURCE);
    const supersededClaim = `service-key-superseded:${crypto.randomUUID()}`;

    const results = await input.db.batch([
      input.db
        .prepare(
          `INSERT INTO admin_user (id, name, email, email_verified, created_at, updated_at, role, banned)
           SELECT ?, ?, ?, 1, ?, ?, 'admin', 0
           WHERE NOT EXISTS (SELECT 1 FROM admin_user)
             AND NOT EXISTS (SELECT 1 FROM admin_user WHERE lower(email) = ?)
             AND NOT EXISTS (SELECT 1 FROM administrator_initial_invitation WHERE id = 1 AND state = 'completed')
             AND NOT EXISTS (SELECT 1 FROM admin_bootstrap_attempt)
             AND NOT EXISTS (SELECT 1 FROM admin_bootstrap_guard WHERE id = 1 AND owner_nonce <> 'initial-invitation-closed')`,
        )
        .bind(userId, input.body.name.trim(), email, nowSeconds, nowSeconds, email),
      input.db
        .prepare(
          `INSERT INTO admin_account (id, account_id, provider_id, user_id, password, created_at, updated_at)
           SELECT ?, ?, 'credential', ?, ?, ?, ?
           WHERE EXISTS (SELECT 1 FROM admin_user WHERE id = ?)`,
        )
        .bind(accountId, userId, userId, password, nowSeconds, nowSeconds, userId),
      input.db
        .prepare(
          `INSERT INTO identity_event
           (id, version, type, occurred_at, actor_realm, actor_id, subject_realm, subject_id, result, request_id, problem_code, metadata)
           SELECT ?, 1, 'administrator-first-created', ?, 'operator', ?, 'administrator', ?, 'success', ?, NULL, ?
           WHERE EXISTS (SELECT 1 FROM admin_user WHERE id = ?)
             AND EXISTS (SELECT 1 FROM admin_account WHERE user_id = ? AND provider_id = 'credential')`,
        )
        .bind(
          eventId,
          nowMs,
          serviceActorId,
          userId,
          input.requestId,
          JSON.stringify({ emailAttestation: 'operator-service-key' }),
          userId,
          userId,
        ),
      input.db
        .prepare(
          `UPDATE administrator_initial_invitation
           SET state = 'completed', claim_token = NULL, claim_expires_at = NULL, completed_at = ?
           WHERE id = 1 AND state = 'pending'
             AND EXISTS (SELECT 1 FROM admin_user WHERE id = ?)`,
        )
        .bind(nowMs, userId),
      input.db
        .prepare(
          `INSERT INTO administrator_initial_invitation
           (id, state, invitation_id, claim_token, claim_expires_at, created_at, completed_at)
           SELECT 1, 'completed', ?, NULL, NULL, ?, ?
           WHERE NOT EXISTS (SELECT 1 FROM administrator_initial_invitation WHERE id = 1)
             AND EXISTS (SELECT 1 FROM admin_user WHERE id = ?)`,
        )
        .bind(userId, nowMs, nowMs, userId),
      input.db
        .prepare(
          `UPDATE administrator_invitation
           SET state = 'cancelled', revision = revision + 1, updated_at = ?,
               sealed_payload = NULL, claim_token = ?, claim_expires_at = NULL
           WHERE state = 'pending'
             AND id = (SELECT invitation_id FROM administrator_initial_invitation WHERE id = 1)
             AND EXISTS (SELECT 1 FROM admin_user WHERE id = ?)`,
        )
        .bind(nowMs, supersededClaim, userId),
      input.db
        .prepare(
          `UPDATE admin_bootstrap_guard
           SET winner_user_id = ?, verification_status = 'service-key-bootstrap'
           WHERE id = 1 AND owner_nonce = 'initial-invitation-closed'
             AND EXISTS (SELECT 1 FROM admin_user WHERE id = ?)`,
        )
        .bind(userId, userId),
    ]);

    const closureChanges = (results[3]?.meta.changes ?? 0) + (results[4]?.meta.changes ?? 0);
    if (
      results[0]?.meta.changes !== 1 ||
      results[1]?.meta.changes !== 1 ||
      results[2]?.meta.changes !== 1 ||
      closureChanges !== 1
    ) {
      const raced = await input.db
        .prepare(`SELECT state FROM administrator_initial_invitation WHERE id = 1`)
        .first<{ state: string }>();
      const racedAdministrator = await input.db
        .prepare('SELECT id FROM admin_user LIMIT 1')
        .first();
      if (raced?.state === 'completed' || racedAdministrator !== null) {
        return { kind: 'already-initialized' };
      }
      if (await hasIncompatibleLegacySignals(input.db)) {
        return { kind: 'conflicting-legacy-state' };
      }
      return { kind: 'internal-error' };
    }

    return {
      kind: 'created',
      value: { id: userId, email, emailVerified: true },
    };
  } catch {
    return { kind: 'internal-error' };
  }
}
