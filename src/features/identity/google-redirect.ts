import { createAuthEndpoint } from 'better-auth/api';
import {
  createAuthorizationURL,
  generateIdTokenNonce,
  generateState,
  parseState,
  verifyProviderIdToken,
} from 'better-auth/oauth2';
import { google } from 'better-auth/social-providers';
import type { FlattenedJWSInput, JWTHeaderParameters, JWTVerifyGetKey } from 'jose';
import { z } from 'zod';

const GOOGLE_AUTHORIZATION_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_SCOPES = ['openid', 'email', 'profile'];

export interface GoogleRedirectOAuthConfig {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly redirectUri: string;
  readonly consumerRedirects: string;
  readonly credentialKeyResolver?: JWTVerifyGetKey;
}

interface GoogleRedirectIdentity {
  readonly subject: string;
  readonly email: string | null;
  readonly emailVerified: boolean;
  readonly hostedDomain: string | null;
}

export const GoogleRedirectOAuthResultSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('cancelled'), completionUrl: z.url() }).strict(),
  z
    .object({
      kind: z.literal('verified-identity'),
      completionUrl: z.url(),
      identity: z
        .object({
          subject: z.string().min(1).max(255),
          email: z.email().max(254).nullable(),
          emailVerified: z.boolean(),
          hostedDomain: z.string().min(1).max(253).nullable(),
        })
        .strict(),
    })
    .strict(),
  z.object({ kind: z.literal('invalid-attempt') }).strict(),
  z.object({ kind: z.literal('invalid-credential') }).strict(),
]);

export const GoogleRedirectAuthorizationResultSchema = z
  .object({ authorizationUrl: z.url() })
  .strict();

export function googleRedirectCompletionUrl(
  consumerRedirects: string,
  consumerOrigin: string,
): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(consumerRedirects);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const completionUrl = (parsed as Record<string, unknown>)[consumerOrigin];
  return typeof completionUrl === 'string' ? completionUrl : null;
}

export function isGoogleRedirectCompletionUrlRegistered(
  consumerRedirects: string,
  completionUrl: string,
): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(consumerRedirects);
  } catch {
    return false;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false;
  return Object.values(parsed).some((registered) => registered === completionUrl);
}

export function createGoogleRedirectOAuthPlugin(config: GoogleRedirectOAuthConfig | undefined) {
  const provider =
    config === undefined
      ? undefined
      : google({
          clientId: config.clientId,
          clientSecret: config.clientSecret,
        });
  const credentialKeyResolver = config?.credentialKeyResolver;
  const verificationProvider =
    provider === undefined || credentialKeyResolver === undefined
      ? provider
      : {
          ...provider,
          idToken: {
            ...provider.idToken,
            jwks: (header: JWTHeaderParameters, token: FlattenedJWSInput) =>
              credentialKeyResolver(header, token),
          },
        };

  return {
    id: 'reader-google-redirect-oauth',
    endpoints: {
      beginGoogleRedirectOAuth: createAuthEndpoint.serverOnly(
        {
          method: 'POST',
          body: z.object({ callbackURL: z.url().max(2048) }).strict(),
        },
        async (ctx) => {
          if (config === undefined || provider === undefined) {
            return ctx.json({ kind: 'unavailable' as const }, { status: 404 });
          }
          if (
            !isGoogleRedirectCompletionUrlRegistered(config.consumerRedirects, ctx.body.callbackURL)
          ) {
            return ctx.json({ kind: 'invalid-attempt' as const }, { status: 400 });
          }

          const nonce = generateIdTokenNonce({ requiresIdTokenNonce: true });
          const attempt = await generateState(ctx, { idTokenNonce: nonce });
          const authorizationUrl = await createAuthorizationURL({
            id: 'google',
            options: provider.options,
            authorizationEndpoint: GOOGLE_AUTHORIZATION_ENDPOINT,
            redirectURI: config.redirectUri,
            state: attempt.state,
            codeVerifier: attempt.codeVerifier,
            scopes: GOOGLE_SCOPES,
            nonce,
          });
          return ctx.json({ authorizationUrl: authorizationUrl.toString() });
        },
      ),
      completeGoogleRedirectOAuth: createAuthEndpoint.serverOnly(
        {
          method: 'POST',
          body: z
            .object({
              state: z.string().min(1).max(512),
              code: z.string().min(1).max(4096).optional(),
              error: z.string().min(1).max(256).optional(),
            })
            .strict(),
        },
        async (ctx) => {
          if (
            config === undefined ||
            provider === undefined ||
            verificationProvider === undefined
          ) {
            return ctx.json({ kind: 'unavailable' as const }, { status: 404 });
          }

          let state: Awaited<ReturnType<typeof parseState>>;
          try {
            state = await parseState(ctx);
          } catch {
            return ctx.json({ kind: 'invalid-attempt' as const }, { status: 400 });
          }
          if (
            state.idTokenNonce === undefined ||
            !isGoogleRedirectCompletionUrlRegistered(config.consumerRedirects, state.callbackURL)
          ) {
            return ctx.json({ kind: 'invalid-attempt' as const }, { status: 400 });
          }
          if (ctx.body.error !== undefined) {
            return ctx.json({ kind: 'cancelled' as const, completionUrl: state.callbackURL });
          }
          if (ctx.body.code === undefined)
            return ctx.json({ kind: 'invalid-attempt' as const }, { status: 400 });

          let tokens;
          try {
            tokens = await provider.validateAuthorizationCode({
              code: ctx.body.code,
              codeVerifier: state.codeVerifier,
              redirectURI: config.redirectUri,
            });
          } catch {
            return ctx.json({ kind: 'invalid-credential' as const }, { status: 401 });
          }
          if (
            typeof tokens.idToken !== 'string' ||
            !(await verifyProviderIdToken(
              verificationProvider,
              tokens.idToken,
              state.idTokenNonce,
              ctx,
            ))
          ) {
            return ctx.json({ kind: 'invalid-credential' as const }, { status: 401 });
          }

          const profile = await provider
            .getUserInfo({
              ...tokens,
              expectedIdTokenNonce: state.idTokenNonce,
            })
            .catch(() => null);
          if (!profile?.data.sub) {
            return ctx.json({ kind: 'invalid-credential' as const }, { status: 401 });
          }
          const identity: GoogleRedirectIdentity = {
            subject: provider.accountSubject({ profile: profile.data, tokens }),
            email: profile.user.email ?? null,
            emailVerified: profile.user.emailVerified,
            hostedDomain:
              typeof profile.data.hd === 'string' ? profile.data.hd.toLowerCase() : null,
          };
          return ctx.json({
            kind: 'verified-identity' as const,
            completionUrl: state.callbackURL,
            identity,
          });
        },
      ),
    },
  };
}

export type GoogleRedirectResult =
  | 'authenticated'
  | 'verification-required'
  | 'account-exists'
  | 'registration-disabled'
  | 'cancelled';

export function googleLoginResultUrl(
  completionUrl: string,
  result: GoogleRedirectResult,
  code?: string | null,
): string {
  const target = new URL(completionUrl);
  target.searchParams.set('google_login', result);
  if (code !== undefined && code !== null) target.searchParams.set('code', code);
  return target.toString();
}
