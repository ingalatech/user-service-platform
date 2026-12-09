import type { D1Database } from '@cloudflare/workers-types';
import type { IdentityRuntime } from './identity-runtime.js';
import type { AdministratorMessageSchedulingResult } from './admin-administrator-email.js';
import { digestVerificationToken } from './verification-token.js';
import { materializeExpiry } from './admin-administrator-invitations.js';

const DISPATCH_LEASE_MS = 30_000;

type InitialInvitationResult =
  | { readonly kind: 'created' }
  | { readonly kind: 'already-initialized' }
  | { readonly kind: 'in-progress' }
  | { readonly kind: 'delivery-failed' }
  | { readonly kind: 'conflicting-legacy-state' }
  | { readonly kind: 'internal-error' };

interface InitialState {
  readonly state: 'pending' | 'completed';
  readonly invitation_id: string;
  readonly claim_token: string | null;
  readonly claim_expires_at: number | null;
}

function makeToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
}

async function legacySignals(db: D1Database): Promise<boolean> {
  const [guard, attempts] = await Promise.all([
    db.prepare('SELECT id FROM admin_bootstrap_guard LIMIT 1').first(),
    db.prepare('SELECT user_id FROM admin_bootstrap_attempt LIMIT 1').first(),
  ]);
  return guard !== null || attempts !== null;
}

export async function createInitialAdministratorInvitation(input: {
  readonly db: D1Database;
  readonly runtime: IdentityRuntime;
  readonly email: string;
  readonly accessSubject: string;
  readonly requestId: string;
  readonly schedule?: (payload: string) => Promise<AdministratorMessageSchedulingResult>;
}): Promise<InitialInvitationResult> {
  try {
    const now = Date.now();
    let initial = await input.db
      .prepare(
        'SELECT state,invitation_id,claim_token,claim_expires_at FROM administrator_initial_invitation WHERE id=1',
      )
      .first<InitialState>();
    let ownsClaim = false;

    if (initial?.state === 'completed') return { kind: 'already-initialized' };
    if (initial === null) {
      const admin = await input.db.prepare('SELECT id FROM admin_user LIMIT 1').first();
      if (admin !== null) return { kind: 'already-initialized' };
      if (await legacySignals(input.db)) return { kind: 'conflicting-legacy-state' };

      const email = input.email.trim().normalize('NFC');
      const normalizedEmail = email.toLowerCase();
      const inviteToken = makeToken();
      const digest = await digestVerificationToken(inviteToken);
      const sealedPayload = await input.runtime.sealAdministratorInvitationMessage({
        to: email,
        token: inviteToken,
      });
      if (sealedPayload === null) return { kind: 'internal-error' };
      const id = crypto.randomUUID();
      const claim = `initial:${crypto.randomUUID()}`;
      const expiry = now + input.runtime.administratorInvitationTtlSeconds * 1000;
      const accessActorId = await digestVerificationToken(input.accessSubject);
      const results = await input.db.batch([
        input.db
          .prepare(
            `INSERT INTO administrator_initial_invitation
               (id,state,invitation_id,claim_token,claim_expires_at,created_at,completed_at)
             SELECT 1,'pending',?,?,?, ?,NULL
             WHERE NOT EXISTS (SELECT 1 FROM administrator_initial_invitation)
               AND NOT EXISTS (SELECT 1 FROM admin_user)
               AND NOT EXISTS (SELECT 1 FROM admin_bootstrap_guard)
               AND NOT EXISTS (SELECT 1 FROM admin_bootstrap_attempt)`,
          )
          .bind(id, claim, now + DISPATCH_LEASE_MS, now),
        input.db
          .prepare(
            `INSERT INTO admin_bootstrap_guard
               (id,owner_nonce,expires_at,completed_at,provisional_user_id,winner_user_id,verification_status)
             SELECT 1,'initial-invitation-closed',?,?,NULL,NULL,'invitation-pending'
             WHERE EXISTS (SELECT 1 FROM administrator_initial_invitation
               WHERE id=1 AND state='pending' AND invitation_id=? AND claim_token=?)
             ON CONFLICT(id) DO UPDATE SET
               completed_at=COALESCE(admin_bootstrap_guard.completed_at,excluded.completed_at),
               verification_status=COALESCE(admin_bootstrap_guard.verification_status,excluded.verification_status)`,
          )
          .bind(now, now, id, claim),
        input.db
          .prepare(
            `INSERT INTO administrator_invitation
               (id,email,normalized_email,token_digest,state,revision,expires_at,cooldown_until,
                sealed_payload,claim_token,claim_expires_at,created_by,created_at,updated_at)
             SELECT ?,?,?,?,'pending',1,?,?,?, ?,?, ?,?,?
             WHERE EXISTS (SELECT 1 FROM administrator_initial_invitation
               WHERE id=1 AND state='pending' AND invitation_id=? AND claim_token=?)`,
          )
          .bind(
            id,
            email,
            normalizedEmail,
            digest,
            expiry,
            now,
            sealedPayload,
            claim,
            now + DISPATCH_LEASE_MS,
            accessActorId,
            now,
            now,
            id,
            claim,
          ),
        input.db
          .prepare(
            `INSERT INTO identity_event
             (id,version,type,occurred_at,actor_realm,actor_id,subject_realm,subject_id,result,request_id,problem_code,metadata)
             SELECT ?,1,'administrator-invitation-created',?,'operator',?,'administrator',?,'success',?,NULL,'{"initial":true}'
             WHERE EXISTS (SELECT 1 FROM administrator_invitation WHERE id=? AND state='pending')`,
          )
          .bind(crypto.randomUUID(), now, accessActorId, id, input.requestId, id),
      ]);
      if (
        results[0]?.meta.changes !== 1 ||
        results[1]?.meta.changes !== 1 ||
        results[2]?.meta.changes !== 1
      ) {
        initial = await input.db
          .prepare(
            'SELECT state,invitation_id,claim_token,claim_expires_at FROM administrator_initial_invitation WHERE id=1',
          )
          .first<InitialState>();
        ownsClaim = initial?.claim_token === claim;
        if (initial === null) {
          const winner = await input.db.prepare('SELECT id FROM admin_user LIMIT 1').first();
          return winner === null
            ? { kind: 'conflicting-legacy-state' }
            : { kind: 'already-initialized' };
        }
      } else {
        initial = {
          state: 'pending',
          invitation_id: id,
          claim_token: claim,
          claim_expires_at: now + DISPATCH_LEASE_MS,
        };
        ownsClaim = true;
      }
    }

    if (initial.state !== 'pending') return { kind: 'already-initialized' };
    let claim = initial.claim_token;
    if (claim === null || (initial.claim_expires_at ?? 0) <= now) {
      claim = `initial:${crypto.randomUUID()}`;
      const claimed = await input.db
        .prepare(
          `UPDATE administrator_initial_invitation SET claim_token=?,claim_expires_at=?
           WHERE id=1 AND state='pending' AND invitation_id=? AND (claim_expires_at IS NULL OR claim_expires_at<=?)`,
        )
        .bind(claim, now + DISPATCH_LEASE_MS, initial.invitation_id, now)
        .run();
      if (claimed.meta.changes !== 1) return { kind: 'in-progress' };
      ownsClaim = true;
    } else if ((initial.claim_token ?? '').startsWith('initial:')) {
      if (!ownsClaim) return { kind: 'in-progress' };
    }

    const invitation = await input.db
      .prepare("SELECT sealed_payload FROM administrator_invitation WHERE id=? AND state='pending'")
      .bind(initial.invitation_id)
      .first<{ sealed_payload: string | null }>();
    if (invitation === null) {
      const stale = await input.db
        .prepare('SELECT * FROM administrator_invitation WHERE id=?')
        .bind(initial.invitation_id)
        .first<{
          id: string;
          email: string;
          normalized_email: string;
          token_digest: string;
          state: 'pending' | 'accepted' | 'cancelled' | 'superseded' | 'expired';
          revision: number;
          expires_at: number;
          cooldown_until: number;
          sealed_payload: string | null;
          claim_token: string | null;
          claim_expires_at: number | null;
          created_by: string;
          created_at: number;
          updated_at: number;
          accepted_at: number | null;
        }>();
      if (stale === null) return { kind: 'conflicting-legacy-state' };
      if (stale.state === 'pending' && stale.expires_at <= now) {
        await materializeExpiry(input.db, stale, now);
        stale.state = 'expired';
        stale.sealed_payload = null;
      }
      if (
        stale.state !== 'expired' ||
        stale.sealed_payload !== null ||
        (await input.db.prepare('SELECT id FROM admin_user LIMIT 1').first()) !== null
      )
        return { kind: 'conflicting-legacy-state' };

      const email = stale.email;
      const inviteToken = makeToken();
      const digest = await digestVerificationToken(inviteToken);
      const sealedPayload = await input.runtime.sealAdministratorInvitationMessage({
        to: email,
        token: inviteToken,
      });
      if (sealedPayload === null) return { kind: 'internal-error' };
      const claimToken = `initial:${crypto.randomUUID()}`;
      const expiry = now + input.runtime.administratorInvitationTtlSeconds * 1000;
      const createdBy = await digestVerificationToken(input.accessSubject);
      const renewed = await input.db.batch([
        input.db
          .prepare(
            `UPDATE administrator_invitation
             SET token_digest=?,state='pending',revision=revision+1,expires_at=?,cooldown_until=?,
                 sealed_payload=?,claim_token=?,claim_expires_at=?,created_by=?,updated_at=?
             WHERE id=? AND state='expired' AND sealed_payload IS NULL
               AND EXISTS (SELECT 1 FROM administrator_initial_invitation
                 WHERE id=1 AND state='pending' AND invitation_id=? AND claim_token=?)
               AND NOT EXISTS (SELECT 1 FROM admin_user)`,
          )
          .bind(
            digest,
            expiry,
            now,
            sealedPayload,
            claimToken,
            now + DISPATCH_LEASE_MS,
            createdBy,
            now,
            stale.id,
            stale.id,
            claim,
          ),
        input.db
          .prepare(
            `INSERT INTO identity_event
             (id,version,type,occurred_at,actor_realm,actor_id,subject_realm,subject_id,result,request_id,problem_code,metadata)
             SELECT ?,1,'administrator-invitation-created',?,'operator',?,'administrator',?,'success',?,NULL,'{"initial":true}'
             WHERE EXISTS (SELECT 1 FROM administrator_invitation
               WHERE id=? AND state='pending' AND revision=? AND claim_token=? AND token_digest=?)`,
          )
          .bind(
            crypto.randomUUID(),
            now,
            createdBy,
            stale.id,
            input.requestId,
            stale.id,
            stale.revision + 1,
            claimToken,
            digest,
          ),
      ]);
      if (renewed[0]?.meta.changes !== 1 || renewed[1]?.meta.changes !== 1)
        return { kind: 'in-progress' };
      const schedule =
        input.schedule ?? input.runtime.retryAdministratorMessageScheduling.bind(input.runtime);
      const delivery = await schedule(sealedPayload).catch(() => 'rejected' as const);
      if (delivery !== 'accepted') {
        await input.db
          .prepare(
            `UPDATE administrator_initial_invitation SET claim_expires_at=?
             WHERE id=1 AND state='pending' AND claim_token=?`,
          )
          .bind(now, claim)
          .run();
        return { kind: 'delivery-failed' };
      }
      await input.db.batch([
        input.db
          .prepare(
            `UPDATE administrator_initial_invitation SET claim_token='delivered',claim_expires_at=NULL
             WHERE id=1 AND state='pending' AND claim_token=?`,
          )
          .bind(claim),
        input.db
          .prepare(
            `UPDATE administrator_invitation SET sealed_payload=NULL,claim_token='delivered',claim_expires_at=NULL,updated_at=?
             WHERE id=? AND state='pending' AND token_digest=?`,
          )
          .bind(now, stale.id, digest),
      ]);
      return { kind: 'created' };
    }
    if (invitation.sealed_payload === null) return { kind: 'created' };
    const schedule =
      input.schedule ?? input.runtime.retryAdministratorMessageScheduling.bind(input.runtime);
    const delivery = await schedule(invitation.sealed_payload).catch(() => 'rejected' as const);
    if (delivery !== 'accepted') {
      await input.db
        .prepare(
          `UPDATE administrator_initial_invitation SET claim_expires_at=? WHERE id=1 AND claim_token=? AND state='pending'`,
        )
        .bind(now, claim)
        .run();
      return { kind: 'delivery-failed' };
    }
    await input.db.batch([
      input.db
        .prepare(
          `UPDATE administrator_initial_invitation SET claim_token='delivered',claim_expires_at=NULL
           WHERE id=1 AND state='pending' AND claim_token=?`,
        )
        .bind(claim),
      input.db
        .prepare(
          `UPDATE administrator_invitation SET sealed_payload=NULL,claim_token='delivered',claim_expires_at=NULL,updated_at=?
           WHERE id=? AND state='pending'`,
        )
        .bind(now, initial.invitation_id),
    ]);
    return { kind: 'created' };
  } catch {
    return { kind: 'internal-error' };
  }
}
