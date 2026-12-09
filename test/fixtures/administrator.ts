import type { D1Database } from '@cloudflare/workers-types';
import { hashPassword } from 'better-auth/crypto';

export async function seedFixtureAdministrator(input: {
  readonly db: D1Database;
  readonly email: string;
  readonly name?: string;
  readonly password: string;
  readonly verified?: boolean;
}): Promise<string> {
  const id = crypto.randomUUID();
  const now = Math.floor(Date.now() / 1_000);
  const password = await hashPassword(input.password);
  await input.db.batch([
    input.db
      .prepare(
        `INSERT INTO admin_user (id,name,email,email_verified,created_at,updated_at,role,banned)
         VALUES (?,?,?,?,?,?,'admin',0)`,
      )
      .bind(
        id,
        input.name ?? 'Fixture Administrator',
        input.email,
        input.verified === false ? 0 : 1,
        now,
        now,
      ),
    input.db
      .prepare(
        `INSERT INTO admin_account (id,account_id,provider_id,user_id,password,created_at,updated_at)
         VALUES (?,?,'credential',?,?,?,?)`,
      )
      .bind(crypto.randomUUID(), id, id, password, now, now),
  ]);
  return id;
}

export function fixtureSessionCookie(response: Response): string {
  if (!response.ok) throw new Error('Fixture Administrator login failed.');
  const cookie = response.headers.get('set-cookie')?.split(';')[0]?.trim();
  if (!cookie) throw new Error('Fixture Administrator login did not issue a cookie.');
  return cookie;
}

export async function seedAndLoginFixtureAdministrator(input: {
  readonly db: D1Database;
  readonly email: string;
  readonly name?: string;
  readonly password: string;
  readonly login: () => Promise<Response>;
}): Promise<{ readonly id: string; readonly cookie: string }> {
  const id = await seedFixtureAdministrator(input);
  const response = await input.login();
  return { id, cookie: fixtureSessionCookie(response) };
}
