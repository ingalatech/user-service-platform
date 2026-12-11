import type { D1Database } from '@cloudflare/workers-types';
import type { AccountDetails, UpdateAccountDetails } from './contract.js';
import { callIdentityEngine, readIdentityEngineFailure, responseCookies } from './engine-result.js';
import type { IdentityRuntime } from './identity-runtime.js';

export type AccountDetailsReadOutcome =
  | { readonly kind: 'success'; readonly value: AccountDetails }
  | { readonly kind: 'unauthenticated' }
  | { readonly kind: 'internal-error' };

export type AccountDetailsUpdateOutcome =
  | {
      readonly kind: 'success';
      readonly cookies: readonly string[];
    }
  | { readonly kind: 'unauthenticated' }
  | { readonly kind: 'bad-request' }
  | { readonly kind: 'internal-error' };

// Account Details operations are an application-owned Identity capability.
// Better Auth owns cookie-authenticated persistence; Bearer-authenticated
// Reader updates use the already validated session identity and D1 directly.
// This module owns the safe projection and maps outcomes to the feature boundary.
export function createAccountDetailsOperations(runtime: IdentityRuntime, db: D1Database) {
  const auth = runtime.authentication();

  async function read(headers: Headers): Promise<AccountDetailsReadOutcome> {
    try {
      const identity = await runtime.resolveSessionContext(headers);
      if (identity === null) return { kind: 'unauthenticated' };
      if (headers.has('authorization')) {
        const user = await db
          .prepare(
            `SELECT first_name AS firstName, last_name AS lastName,
                    birth_date AS birthDate, phone, image
             FROM "user" WHERE id = ?`,
          )
          .bind(identity.user.id)
          .first();
        return user === null
          ? { kind: 'unauthenticated' }
          : { kind: 'success', value: projectAccountDetails(user) };
      }
      const session = await auth.api.getSession({
        headers,
        query: { disableCookieCache: true },
      });
      if (session?.user.id !== identity.user.id) return { kind: 'unauthenticated' };
      return { kind: 'success', value: projectAccountDetails(session.user) };
    } catch {
      return { kind: 'internal-error' };
    }
  }

  async function update(
    headers: Headers,
    patch: UpdateAccountDetails,
  ): Promise<AccountDetailsUpdateOutcome> {
    const identity = await runtime.resolveSessionContext(headers);
    if (identity === null) return { kind: 'unauthenticated' };
    if (headers.has('authorization')) {
      const columns = [
        { property: 'firstName', column: 'first_name' },
        { property: 'lastName', column: 'last_name' },
        { property: 'birthDate', column: 'birth_date' },
        { property: 'phone', column: 'phone' },
        { property: 'image', column: 'image' },
      ] as const;
      const assignments: string[] = [];
      const values: (string | number | null)[] = [];
      for (const field of columns) {
        const value = patch[field.property];
        if (value === undefined) continue;
        assignments.push(`"${field.column}" = ?`);
        values.push(value);
      }
      assignments.push('updated_at = ?');
      values.push(Math.floor(Date.now() / 1_000));
      values.push(identity.user.id);
      try {
        const updated = await db
          .prepare(`UPDATE "user" SET ${assignments.join(', ')} WHERE id = ?`)
          .bind(...values)
          .run();
        return updated.meta.changes === 1
          ? { kind: 'success', cookies: [] }
          : { kind: 'unauthenticated' };
      } catch {
        return { kind: 'internal-error' };
      }
    }
    // In pinned Better Auth 1.7.12, updateUser awaits the D1 adapter update
    // before signing/reissuing its session cookie. Cookie/cache work can still
    // fail after D1 commits; that commit and HTTP response delivery are not a
    // distributed transaction. Once the engine returns success, don't perform
    // another session read that could turn a committed write into a false error.
    const response = await callIdentityEngine(() =>
      auth.api.updateUser({
        body: patch,
        headers,
        asResponse: true,
      }),
    );
    if (!(response instanceof Response)) {
      if (response.status === 401) return { kind: 'unauthenticated' };
      if (response.status === 400) return { kind: 'bad-request' };
      return { kind: 'internal-error' };
    }
    if (!response.ok) {
      const failure = await readIdentityEngineFailure(response);
      if (failure.status === 401) return { kind: 'unauthenticated' };
      if (failure.status === 400) return { kind: 'bad-request' };
      return { kind: 'internal-error' };
    }

    return {
      kind: 'success',
      cookies: responseCookies(response),
    };
  }

  return { read, update };
}

export function projectAccountDetails(user: {
  readonly firstName?: unknown;
  readonly lastName?: unknown;
  readonly birthDate?: unknown;
  readonly phone?: unknown;
  readonly image?: unknown;
}): AccountDetails {
  return {
    firstName: nullableString(user.firstName),
    lastName: nullableString(user.lastName),
    birthDate: nullableString(user.birthDate),
    phone: nullableString(user.phone),
    image: nullableString(user.image),
  };
}

function nullableString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}
