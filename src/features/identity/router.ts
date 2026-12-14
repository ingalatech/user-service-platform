import { OpenAPIHono } from '@hono/zod-openapi';
import type { Context } from 'hono';
import type { Env } from '../../env.js';
import { PROBLEM_JSON, createProblem, type ProblemCode } from '../../shared/problem.js';
import { createAdminUserReader } from './admin-users.js';
import {
  getAdminAdministrator,
  listAdminAdministrators,
  readAdminAdministratorActivity,
  setAdminAdministratorAccess,
} from './admin-administrators.js';
import { readAdminAuditEvents } from './admin-audit.js';
import { setReaderAccess, type SetReaderAccessOutcome } from './admin-reader-access.js';
import {
  authorizeReaderDeletionRequestActor,
  createReaderDeletionRequest,
  rejectInvalidReaderDeletionNote,
  transitionReaderDeletionRequest,
  type ReaderDeletionRequestFailure,
} from './admin-reader-deletion-requests.js';
import {
  READER_EMAIL_CHANGE_CANCEL_PATH,
  READER_EMAIL_CHANGE_MESSAGES_PATH,
  READER_EMAIL_CHANGES_PATH,
  cancelReaderEmailChange,
  completeReaderEmailChange,
  resendReaderEmailChangeMessage,
  startReaderEmailChange,
  type CancelReaderEmailChangeOutcome,
  type ResendReaderEmailChangeOutcome,
  type StartReaderEmailChangeOutcome,
} from './admin-reader-email-changes.js';
import {
  ADMINISTRATOR_EMAIL_VERIFICATION_MESSAGE_PATH,
  ADMINISTRATOR_PASSWORD_RECOVERY_MESSAGE_PATH,
  requestAdministratorMessage,
  type AdministratorMessageSchedulingResult,
  type RequestAdministratorMessageOutcome,
} from './admin-administrator-email.js';
import {
  acceptAdministratorInvitation,
  cancelAdministratorInvitation,
  createAdministratorInvitation,
  inspectAdministratorInvitation,
  listAdministratorInvitations,
  resendAdministratorInvitation,
} from './admin-administrator-invitations.js';
import {
  forceReaderEmailVerification,
  READER_EMAIL_VERIFICATION_MESSAGE_PATH,
  READER_PASSWORD_RECOVERY_MESSAGE_PATH,
  requestReaderMessage,
  type ForceReaderEmailVerificationOutcome,
  type RequestReaderMessageOutcome,
} from './admin-reader-email.js';
import { createAdminAccountDetailsOperations } from './admin-account-details.js';
import { authorizeAdministrator } from './admin-authorization.js';
import { readAdminReaderActivity } from './admin-reader-activity.js';
import {
  listAdminReaderSessions,
  revokeAdminReaderSession,
  revokeAllAdminReaderSessions,
} from './admin-reader-sessions.js';
import {
  claimReaderSocialIdentityNotice,
  markReaderSocialIdentityNoticeDispatched,
  markReaderSocialIdentityNoticeScheduled,
  releaseReaderSocialIdentityNoticeClaim,
  unlinkReaderSocialIdentity,
} from './admin-reader-social-identities.js';
import { createAccountDetailsOperations } from './account-details-operations.js';
import type { AccountDetailsUpdateOutcome } from './account-details-operations.js';
import { createAccountPhotoOperations } from './account-photo-operations.js';
import { eraseReader, type ReaderErasureFailure } from './admin-reader-erasure.js';
import type {
  AccountPhotoLockTiming,
  AccountPhotoReferenceWriter,
} from './account-photo-operations.js';
import { createCredentialOperations, type CredentialFailure } from './credential-operations.js';
import {
  ACCOUNT_PHOTO_CORS_ALLOWED_METHODS,
  CONSUMER_CORS_PATHS,
  createConsumerCorsMiddleware,
} from './consumer-cors.js';
import { createReaderStateOperations } from './reader-state-operations.js';
import type { AuthMailer } from './mailer.js';
import type { AdminAdministratorMessageRequest, AdminReaderMessageRequest } from './contract.js';
import { AdminReaderDeletionRequestStatusSchema } from './contract.js';
import { readEffectiveEnvironment, resolveEffectiveConfig } from '../../config/index.js';
import { z } from 'zod';
import { createIdentityRuntime } from './identity-runtime.js';
import type { IdentityRuntime } from './identity-runtime.js';
import { resolveAuthSecret } from './secret.js';
import type { JWTVerifyGetKey } from 'jose';
import { createPasswordPolicyProblemDetails } from './problem.js';
import { readEffectivePasswordPolicy } from './password-policy.js';
import {
  GOOGLE_LOGIN_BROWSER_COOKIE,
  createGoogleLoginNonce,
  completeGoogleLogin,
  googleBrowserBindingCookie,
} from './google-login.js';
import {
  issueReaderJwtCredentials,
  revokeReaderJwtSession,
  rotateReaderJwtCredentials,
} from './reader-jwt.js';
import {
  GoogleRedirectAuthorizationResultSchema,
  GoogleRedirectOAuthResultSchema,
  googleRedirectCompletionUrl,
  isGoogleRedirectCompletionUrlRegistered,
  googleLoginResultUrl,
  type GoogleRedirectResult,
} from './google-redirect.js';
import {
  consumeGoogleRedirectAttempt,
  consumeGoogleRedirectCode,
  createGoogleRedirectAttempt,
  issueGoogleRedirectCode,
} from './google-redirect-code.js';
import {
  GOOGLE_LINK_BROWSER_COOKIE,
  clearGoogleLinkBrowserBindingCookie,
  completeGoogleIdentityLink,
  createGoogleLinkNonce,
  googleLinkBrowserBindingCookie,
} from './google-link.js';
import { authorizeFirstAdministratorWithServiceKey } from './service-key.js';
import { createFirstAdministratorWithServiceKey } from './admin-first-administrator.js';
import {
  readAdminPasswordPolicyHistory,
  readAdminPasswordPolicyResetPreview,
  resetAdminPasswordPolicy,
  saveAdminPasswordPolicy,
} from './admin-password-policy.js';
import {
  adminAdministratorsRoute,
  adminAdministratorDetailRoute,
  adminAdministratorActivityRoute,
  adminAdministratorAccessRoute,
  adminAdministratorInvitationsRoute,
  adminAdministratorInvitationCreateRoute,
  createFirstAdministratorRoute,
  adminAdministratorInvitationResendRoute,
  adminAdministratorInvitationCancelRoute,
  publicAdministratorInvitationInspectRoute,
  publicAdministratorInvitationAcceptRoute,
  adminAdministratorVerificationMessageRoute,
  adminAdministratorPasswordRecoveryMessageRoute,
  adminAuditEventsRoute,
  adminCheckPasswordResetRoute,
  adminLoginRoute,
  accountDetailsRoute,
  uploadAccountPhotoRoute,
  getAccountPhotoRoute,
  deleteAccountPhotoRoute,
  adminMeRoute,
  adminEffectivePasswordPolicyRoute,
  adminSavePasswordPolicyRoute,
  adminPasswordPolicyHistoryRoute,
  adminPasswordPolicyResetPreviewRoute,
  adminPasswordPolicyResetRoute,
  adminRequestPasswordResetRoute,
  adminRequestVerificationRoute,
  adminResetPasswordRoute,
  adminSignOutRoute,
  adminUserDetailRoute,
  adminReaderActivityRoute,
  adminReaderSessionsRoute,
  adminReaderSessionRevokeRoute,
  adminReaderSessionsRevokeAllRoute,
  adminReaderAccessRoute,
  adminReaderSocialIdentityUnlinkRoute,
  adminReaderEmailVerificationRoute,
  adminReaderVerificationMessageRoute,
  adminReaderPasswordRecoveryMessageRoute,
  adminReaderEmailChangeRoute,
  adminReaderEmailChangeMessageRoute,
  adminReaderEmailChangeCancelRoute,
  adminReaderDeletionRequestRoute,
  adminReaderDeletionInboxRoute,
  adminReaderDeletionRequestStatusRoute,
  adminReaderErasureRoute,
  adminUserAccountDetailsRoute,
  adminUsersRoute,
  adminVerifyEmailRoute,
  authConfigRoute,
  googleLoginNonceRoute,
  googleLoginRoute,
  googleReaderJwtNonceRoute,
  googleReaderJwtLoginRoute,
  readerJwtPasswordLoginRoute,
  readerJwtRefreshRoute,
  readerJwtLogoutRoute,
  googleRedirectStartRoute,
  googleRedirectNavigationRoute,
  googleRedirectCallbackRoute,
  googleRedirectCodeExchangeRoute,
  googleLinkNonceRoute,
  googleLinkRoute,
  checkPasswordResetRoute,
  consumerJwksRoute,
  readerStateRoute,
  currentUserRoute,
  loginRoute,
  registerRoute,
  registerWithoutNameRoute,
  requestPasswordResetRoute,
  requestVerificationRoute,
  resetPasswordRoute,
  signOutRoute,
  updateAccountDetailsRoute,
  updateAdminUserAccountDetailsRoute,
  verifyEmailRoute,
} from './route.js';

export interface IdentityRouterOptions {
  // Test seam: an explicitly provided mailer (in-memory in tests) takes
  // precedence over environment resolution.
  readonly authMailer?: AuthMailer;
  // Deterministic Google signing-key resolver for isolated behavior tests.
  readonly googleCredentialKeyResolver?: JWTVerifyGetKey;
  // Narrow scheduling-boundary seam for deterministic message-workflow tests.
  readonly administratorMessageScheduler?: (
    payload: string,
  ) => Promise<AdministratorMessageSchedulingResult>;
  // Narrow deterministic race seam for invitation acceptance tests.
  readonly administratorInvitationAcceptBeforeCommit?: () => Promise<void>;
  // Identity-engine seam for proving post-commit response failures on Account
  // Photo reference writes. Production uses Better Auth directly.
  readonly accountPhotoReferenceWriter?: AccountPhotoReferenceWriter;
  readonly accountDetailsImageUpdater?: (
    update: () => Promise<AccountDetailsUpdateOutcome>,
  ) => Promise<AccountDetailsUpdateOutcome>;
  // Short-lease/heartbeat seam for Worker tests that hold an upload longer
  // than one lease period. Production uses the default long lease and renewal.
  readonly accountPhotoLockTiming?: AccountPhotoLockTiming;
}

type IdentityContext = Context<{ Bindings: Env; Variables: { requestId: string } }>;

// Bounded public cache lifetime for the consumer JWKS document, in seconds
// (spec #150). Receiving verifiers may cache fetched keys this long;
// verification keys themselves are retained in D1 through every outstanding
// token lifetime plus the documented clock tolerance.
const CONSUMER_JWKS_CACHE_MAX_AGE_SECONDS = 300;
const IssuedReaderJwtSessionSchema = z
  .object({
    kind: z.literal('authenticated'),
    sessionId: z.string().min(1).max(255),
    userId: z.string().min(1).max(255),
  })
  .strict();

function requestIdentityRuntime(
  c: IdentityContext,
  authMailer?: AuthMailer,
  googleCredentialKeyResolver?: JWTVerifyGetKey,
): IdentityRuntime {
  let executionContext: { waitUntil(task: Promise<unknown>): void } | undefined;
  try {
    const workerContext = c.executionCtx;
    executionContext = {
      waitUntil: (task) => {
        workerContext.waitUntil(task);
      },
    };
  } catch {
    // Direct Hono app.request tests have no Worker lifetime context. In that
    // seam the accepted scheduler still invokes the mailer and supervises it
    // locally; a real Worker always supplies the context above.
  }
  return createIdentityRuntime({
    env: c.env,
    requestUrl: c.req.url,
    ...(executionContext === undefined ? {} : { executionContext }),
    authMailer,
    ...(googleCredentialKeyResolver === undefined ? {} : { googleCredentialKeyResolver }),
  });
}

function problem<
  const TStatus extends 400 | 401 | 403 | 404 | 409 | 412 | 413 | 428 | 429 | 500 | 503,
>(
  c: IdentityContext,
  status: TStatus,
  code: ProblemCode,
  title: string,
  detail?: string,
  cacheControl?: string,
) {
  return c.json(
    createProblem({
      status,
      code,
      title,
      ...(detail === undefined ? {} : { detail }),
      instance: new URL(c.req.url).pathname,
    }),
    status,
    cacheControl === undefined
      ? { 'Content-Type': PROBLEM_JSON }
      : { 'Content-Type': PROBLEM_JSON, 'Cache-Control': cacheControl },
  );
}

function readerEmailProblem(
  c: IdentityContext,
  outcome: Exclude<
    ForceReaderEmailVerificationOutcome | RequestReaderMessageOutcome,
    { kind: 'success' } | { kind: 'accepted' }
  >,
) {
  switch (outcome.kind) {
    case 'forbidden':
      return problem(c, 403, 'forbidden', 'Forbidden', 'Administrator access is required.');
    case 'administrator-disabled':
      return problem(c, 403, 'administrator-disabled', 'Administrator disabled');
    case 'reader-not-found':
      return problem(c, 404, 'reader-not-found', 'Reader not found');
    case 'active-deletion-request':
      return problem(c, 409, 'active-deletion-request', 'Reader deletion is under review');
    case 'precondition-required':
      return problem(c, 428, 'precondition-required', 'Precondition Required');
    case 'stale-revision':
      return problem(c, 412, 'stale-revision', 'Precondition Failed');
    case 'invalid-transition':
      return problem(c, 409, 'invalid-transition', 'Invalid transition');
    case 'no-usable-login-method':
      return problem(c, 409, 'no-usable-login-method', 'No usable login method');
    case 'idempotency-key-reused':
      return problem(c, 409, 'idempotency-key-reused', 'Idempotency key reused');
    case 'cooldown-active': {
      const response = problem(c, 429, 'cooldown-active', 'Cooldown active');
      response.headers.set('Retry-After', String(outcome.retryAfterSeconds));
      return response;
    }
    case 'delivery-scheduling-failed':
      return problem(c, 503, 'delivery-scheduling-failed', 'Delivery scheduling failed');
    case 'internal-error':
      return problem(c, 500, 'internal-error', 'Internal Server Error');
  }
}

function administratorMessageProblem(
  c: IdentityContext,
  outcome: Exclude<RequestAdministratorMessageOutcome, { kind: 'accepted' }>,
) {
  switch (outcome.kind) {
    case 'forbidden':
      return problem(c, 403, 'forbidden', 'Forbidden', 'Administrator access is required.');
    case 'administrator-disabled':
      return problem(c, 403, 'administrator-disabled', 'Administrator disabled');
    case 'administrator-not-found':
      return problem(c, 404, 'administrator-not-found', 'Administrator not found');
    case 'precondition-required':
      return problem(c, 428, 'precondition-required', 'Precondition Required');
    case 'invalid-transition':
      return problem(c, 409, 'invalid-transition', 'Invalid transition');
    case 'no-usable-login-method':
      return problem(c, 409, 'no-usable-login-method', 'No usable login method');
    case 'idempotency-key-reused':
      return problem(c, 409, 'idempotency-key-reused', 'Idempotency key reused');
    case 'cooldown-active': {
      const response = problem(c, 429, 'cooldown-active', 'Cooldown active');
      response.headers.set('Retry-After', String(outcome.retryAfterSeconds));
      return response;
    }
    case 'delivery-scheduling-failed':
      return problem(c, 503, 'delivery-scheduling-failed', 'Delivery scheduling failed');
    case 'internal-error':
      return problem(c, 500, 'internal-error', 'Internal Server Error');
  }
}

function readerEmailChangeProblem(
  c: IdentityContext,
  outcome: Exclude<
    StartReaderEmailChangeOutcome | CancelReaderEmailChangeOutcome | ResendReaderEmailChangeOutcome,
    { kind: 'success' }
  >,
) {
  switch (outcome.kind) {
    case 'forbidden':
      return problem(c, 403, 'forbidden', 'Forbidden', 'Administrator access is required.');
    case 'administrator-disabled':
      return problem(c, 403, 'administrator-disabled', 'Administrator disabled');
    case 'reader-not-found':
      return problem(c, 404, 'reader-not-found', 'Reader not found');
    case 'active-deletion-request':
      return problem(c, 409, 'active-deletion-request', 'Reader deletion is under review');
    case 'email-change-not-found':
      return problem(c, 404, 'email-change-not-found', 'Email change not found');
    case 'bad-request':
      return problem(c, 400, 'bad-request', 'Bad Request');
    case 'precondition-required':
      return problem(c, 428, 'precondition-required', 'Precondition Required');
    case 'stale-revision':
      return problem(c, 412, 'stale-revision', 'Precondition Failed');
    case 'same-email':
      return problem(c, 409, 'same-email', 'Email is already canonical');
    case 'email-conflict':
      return problem(c, 409, 'email-conflict', 'Email is already reserved');
    case 'invalid-transition':
      return problem(c, 409, 'invalid-transition', 'Invalid transition');
    case 'idempotency-key-reused':
      return problem(c, 409, 'idempotency-key-reused', 'Idempotency key reused');
    case 'cooldown-active': {
      const response = problem(c, 429, 'cooldown-active', 'Cooldown active');
      response.headers.set('Retry-After', String(outcome.retryAfterSeconds));
      return response;
    }
    case 'delivery-scheduling-failed':
      return problem(c, 503, 'delivery-scheduling-failed', 'Delivery scheduling failed');
    case 'internal-error':
      return problem(c, 500, 'internal-error', 'Internal Server Error');
  }
}

function readerDeletionRequestProblem(c: IdentityContext, outcome: ReaderDeletionRequestFailure) {
  switch (outcome.kind) {
    case 'forbidden':
      return problem(c, 403, 'forbidden', 'Forbidden', 'Administrator access is required.');
    case 'administrator-disabled':
      return problem(c, 403, 'administrator-disabled', 'Administrator disabled');
    case 'reader-not-found':
      return problem(c, 404, 'reader-not-found', 'Reader not found');
    case 'deletion-request-not-found':
      return problem(c, 404, 'deletion-request-not-found', 'Deletion request not found');
    case 'bad-request':
      return problem(c, 400, 'bad-request', 'Bad Request');
    case 'precondition-required':
      return problem(c, 428, 'precondition-required', 'Precondition Required');
    case 'stale-revision':
      return problem(c, 412, 'stale-revision', 'Precondition Failed');
    case 'active-deletion-request':
      return problem(
        c,
        409,
        'active-deletion-request',
        'An active deletion request already exists',
      );
    case 'invalid-transition':
      return problem(c, 409, 'invalid-transition', 'Invalid deletion-request transition');
    case 'idempotency-key-reused':
      return problem(c, 409, 'idempotency-key-reused', 'Idempotency key reused');
    case 'internal-error':
      return problem(c, 500, 'internal-error', 'Internal Server Error');
  }
}

function readerErasureProblem(c: IdentityContext, outcome: ReaderErasureFailure) {
  switch (outcome.kind) {
    case 'forbidden':
      return problem(c, 403, 'forbidden', 'Forbidden', 'Administrator access is required.');
    case 'administrator-disabled':
      return problem(c, 403, 'administrator-disabled', 'Administrator disabled');
    case 'production-operation-disabled':
      return problem(
        c,
        403,
        'production-operation-disabled',
        'Reader erasure is disabled in production',
      );
    case 'reader-not-found':
      return problem(c, 404, 'reader-not-found', 'Reader not found');
    case 'deletion-request-not-found':
      return problem(c, 404, 'deletion-request-not-found', 'Deletion request not found');
    case 'precondition-required':
      return problem(c, 428, 'precondition-required', 'Precondition Required');
    case 'stale-revision':
      return problem(c, 412, 'stale-revision', 'Precondition Failed');
    case 'idempotency-key-reused':
      return problem(c, 409, 'idempotency-key-reused', 'Idempotency key reused');
    case 'invalid-transition':
      return problem(c, 409, 'invalid-transition', 'Invalid deletion-request transition');
    case 'reader-erasure-blocked':
      return problem(c, 409, 'reader-erasure-blocked', 'Reader erasure is blocked');
    case 'internal-error':
      return problem(c, 500, 'internal-error', 'Internal Server Error');
  }
}

function readerAccessProblem(
  c: IdentityContext,
  outcome: Exclude<SetReaderAccessOutcome, { kind: 'success' }>,
) {
  switch (outcome.kind) {
    case 'forbidden':
      return problem(c, 403, 'forbidden', 'Forbidden', 'Administrator access is required.');
    case 'administrator-disabled':
      return problem(c, 403, 'administrator-disabled', 'Administrator disabled');
    case 'reader-not-found':
      return problem(c, 404, 'reader-not-found', 'Reader not found');
    case 'active-deletion-request':
      return problem(c, 409, 'active-deletion-request', 'Reader deletion is under review');
    case 'bad-request':
      return problem(c, 400, 'bad-request', 'Bad Request');
    case 'precondition-required':
      return problem(c, 428, 'precondition-required', 'Precondition Required');
    case 'stale-revision':
      return problem(c, 412, 'stale-revision', 'Precondition Failed');
    case 'internal-error':
      return problem(c, 500, 'internal-error', 'Internal Server Error');
  }
}

// An Administrator endpoint never resolves a Reader cookie. It reports the
// explicitly foreign realm as forbidden for the SPA's denied-session UX while
// keeping anonymous and invalid Administrator credentials unauthenticated.
function administratorSessionProblem(c: IdentityContext) {
  const cookie = c.req.header('cookie') ?? '';
  return /(?:^|;\s*)(?:__Secure-)?rch-reader\.session_token=/.test(cookie)
    ? problem(c, 403, 'forbidden', 'Forbidden', 'Reader sessions cannot access Administration.')
    : problem(c, 401, 'unauthenticated', 'Unauthenticated');
}

function credentialProblem(c: IdentityContext, failure: CredentialFailure, cacheControl?: string) {
  switch (failure.kind) {
    case 'email-password-disabled':
      return problem(
        c,
        403,
        'email-password-disabled',
        'Email authentication is disabled',
        undefined,
        cacheControl,
      );
    case 'registration-disabled':
      return problem(
        c,
        403,
        'registration-disabled',
        'Registration is disabled',
        'Registration is disabled.',
        cacheControl,
      );
    case 'password-policy-violation':
      return c.json(createPasswordPolicyProblemDetails(failure, new URL(c.req.url).pathname), 400, {
        'Content-Type': PROBLEM_JSON,
        'Cache-Control': 'no-store',
      });
    case 'email-verification-required':
      return problem(
        c,
        403,
        'email-verification-required',
        'Email verification required',
        'Verify the email address before signing in.',
        cacheControl,
      );
    case 'invalid-credentials':
      return problem(c, 401, 'invalid-credentials', 'Invalid credentials', undefined, cacheControl);
    case 'administrator-disabled':
      return problem(
        c,
        403,
        'administrator-disabled',
        'Administrator disabled',
        undefined,
        cacheControl,
      );
    case 'verification-invalid':
      return problem(
        c,
        400,
        'verification-invalid',
        'Invalid or expired verification',
        'The verification action is invalid or has expired.',
        cacheControl,
      );
    case 'reset-invalid':
      return problem(
        c,
        400,
        'reset-invalid',
        'Invalid or expired password reset',
        'The password-reset action is invalid or has expired.',
        cacheControl,
      );
    case 'bad-request':
      return problem(c, 400, 'bad-request', 'Bad Request', undefined, cacheControl);
    case 'internal-error':
      return problem(c, 500, 'internal-error', 'Internal Server Error', undefined, cacheControl);
    case 'service-unavailable':
      return problem(
        c,
        503,
        'service-unavailable',
        'Service Unavailable',
        undefined,
        cacheControl ?? 'no-store',
      );
  }
}

// Explicit Origin/Fetch Metadata protection for cookie-auth mutation
// operations (spec #150, ADR-0013). Returns a rejection response when the
// request must not mutate cookie-authenticated state, null when it may
// proceed. Configuration defects fail closed as 500. The optional cache
// control keeps token-route rejections private, no-store.
function guardCookieMutation(
  c: IdentityContext,
  runtime: IdentityRuntime,
  cacheControl?: string,
): ReturnType<typeof problem> | null {
  let allowed: boolean;
  try {
    allowed = runtime.cookieMutationAllowed(c.req.raw.headers);
  } catch {
    return problem(c, 500, 'internal-error', 'Internal Server Error', undefined, cacheControl);
  }
  if (!allowed) {
    return problem(
      c,
      403,
      'forbidden',
      'Forbidden',
      'The request origin is not allowed for this operation.',
      cacheControl,
    );
  }
  return null;
}

function forwardSessionCookies(c: IdentityContext, cookies: readonly string[]): void {
  for (const cookie of cookies) {
    c.header('Set-Cookie', cookie, { append: true });
  }
}

function forwardResponseCookies(c: IdentityContext, response: Response): void {
  for (const cookie of response.headers.getSetCookie()) {
    c.header('Set-Cookie', cookie, { append: true });
  }
}

async function beginGoogleRedirect(input: {
  readonly context: IdentityContext;
  readonly runtime: IdentityRuntime;
  readonly origin: string;
  readonly verifier: string;
}): Promise<
  | { readonly kind: 'started'; readonly authorizationUrl: string }
  | { readonly kind: 'forbidden' }
  | { readonly kind: 'internal-error' }
> {
  try {
    const effective = resolveEffectiveConfig({
      environment: input.context.env.ENVIRONMENT,
      runtime: { ...input.context.env },
    });
    const completionUrl = googleRedirectCompletionUrl(
      effective.config.AUTH_GOOGLE_CONSUMER_REDIRECTS,
      input.origin,
    );
    if (completionUrl === null) return { kind: 'forbidden' };

    const response = await input.runtime.authentication().api.beginGoogleRedirectOAuth({
      body: { callbackURL: completionUrl },
      headers: input.context.req.raw.headers,
      asResponse: true,
    });
    forwardResponseCookies(input.context, response);
    if (!response.ok) return { kind: 'internal-error' };

    const payload: unknown = await response.json().catch(() => null);
    const parsed = GoogleRedirectAuthorizationResultSchema.safeParse(payload);
    if (!parsed.success) return { kind: 'internal-error' };
    const authorization = new URL(parsed.data.authorizationUrl);
    const state = authorization.searchParams.get('state');
    if (
      state === null ||
      !(await createGoogleRedirectAttempt({
        db: input.context.env.DB,
        state,
        consumerOrigin: input.origin,
        verifier: input.verifier,
      }))
    ) {
      return { kind: 'internal-error' };
    }
    return { kind: 'started', authorizationUrl: parsed.data.authorizationUrl };
  } catch {
    return { kind: 'internal-error' };
  }
}

function cookieValue(headers: Headers, name: string): string | undefined {
  const cookieHeader = headers.get('cookie');
  if (cookieHeader === null) return undefined;
  for (const part of cookieHeader.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0 || part.slice(0, separator).trim() !== name) continue;
    return part.slice(separator + 1).trim();
  }
  return undefined;
}

async function readerSessionBinding(
  runtime: IdentityRuntime,
  headers: Headers,
  requestId: string,
): Promise<{ readonly readerId: string; readonly sessionId: string } | null> {
  const context = await runtime.resolveSessionContext(headers, requestId);
  if (context === null) return null;
  const current = await runtime.authentication().api.getSession({
    headers,
    query: { disableCookieCache: true },
  });
  return current !== null && current.user.id === context.user.id
    ? { readerId: context.user.id, sessionId: current.session.id }
    : null;
}

// Identity feature router (vertical slice, ADR-0002). Contract-bearing
// routes stay on the OpenAPI-aware router so their definitions survive
// mounting under `/v1`. Application operation modules map engine and D1
// outcomes onto the contracts; this router adapts those outcomes to HTTP
// without exposing Better Auth, session-token or D1 row types.
export function createIdentityRouter(options: IdentityRouterOptions = {}) {
  const router = new OpenAPIHono<{ Bindings: Env; Variables: { requestId: string } }>({
    defaultHook: (result, c) => {
      if (result.success) return undefined;
      const path = new URL(c.req.url).pathname;
      const policyEdit = c.req.method === 'PUT' && path === '/v1/admin/settings/password-policy';
      if (policyEdit) {
        const fieldErrors: Record<string, string> = {};
        for (const issue of result.error.issues) {
          const field = issue.path[0];
          if (
            typeof field === 'string' &&
            [
              'minLength',
              'maxLength',
              'minUppercase',
              'minLowercase',
              'minDigits',
              'minSymbols',
            ].includes(field) &&
            fieldErrors[field] === undefined
          ) {
            fieldErrors[field] = issue.message;
          }
        }
        return c.json(
          {
            ...createProblem({
              status: 400,
              code: 'password-policy-invalid',
              title: 'Invalid password policy',
              detail: 'Correct the highlighted password policy fields.',
              instance: path,
            }),
            fieldErrors,
          },
          400,
          { 'Content-Type': PROBLEM_JSON, 'Cache-Control': 'private, no-store' },
        );
      }
      return c.json(
        createProblem({
          status: 400,
          code: 'bad-request',
          title: 'Bad Request',
          detail: 'The request did not match the public contract.',
          instance: path,
        }),
        400,
        {
          'Content-Type': PROBLEM_JSON,
          'Cache-Control': path.startsWith('/v1/admin/') ? 'private, no-store' : 'no-store',
        },
      );
    },
  });
  const override = options.authMailer;

  router.openapi(publicAdministratorInvitationInspectRoute, async (c) => {
    c.header('Cache-Control', 'no-store');
    const outcome = await inspectAdministratorInvitation({
      db: c.env.DB,
      token: c.req.valid('json').token,
      requestId: c.get('requestId'),
    });
    if (outcome.kind !== 'success')
      return problem(c, 404, 'verification-invalid', 'Invitation unavailable') as never;
    return c.json(outcome.value, 200);
  });
  router.openapi(publicAdministratorInvitationAcceptRoute, async (c) => {
    c.header('Cache-Control', 'no-store');
    const runtime = requestIdentityRuntime(c, override);
    const outcome = await acceptAdministratorInvitation({
      db: c.env.DB,
      runtime,
      body: c.req.valid('json'),
      requestId: c.get('requestId'),
      ...(options.administratorInvitationAcceptBeforeCommit === undefined
        ? {}
        : { beforeCommit: options.administratorInvitationAcceptBeforeCommit }),
    });
    if (outcome.kind === 'invalid-invitation')
      return problem(c, 404, 'verification-invalid', 'Invitation unavailable') as never;
    if (outcome.kind === 'password-policy-violation')
      return problem(c, 400, 'bad-request', 'Password does not meet policy') as never;
    if (outcome.kind === 'password-confirmation-mismatch')
      return problem(c, 400, 'bad-request', 'Password confirmation does not match') as never;
    if (outcome.kind === 'email-password-disabled')
      return problem(
        c,
        403,
        'email-password-disabled',
        'Email/password authentication is disabled',
      ) as never;
    if (outcome.kind === 'service-unavailable')
      return problem(
        c,
        503,
        'service-unavailable',
        'Service Unavailable',
        undefined,
        'no-store',
      ) as never;
    if (outcome.kind === 'email-conflict')
      return problem(c, 409, 'email-conflict', 'Administrator email already exists') as never;
    if (outcome.kind !== 'success')
      return problem(c, 500, 'internal-error', 'Internal Server Error') as never;
    return c.json(outcome.value, 201);
  });

  router.openapi(adminAdministratorInvitationsRoute, async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const runtime = requestIdentityRuntime(c, override);
    const session = await runtime.resolveAdministratorSessionContext(
      c.req.raw.headers,
      c.get('requestId'),
    );
    if (session === null) return administratorSessionProblem(c) as never;
    const result = await listAdministratorInvitations({
      db: c.env.DB,
      runtime,
      actorId: session.administrator.id,
      headers: c.req.raw.headers,
      query: c.req.valid('query'),
    });
    if (result.kind === 'forbidden') return problem(c, 403, 'forbidden', 'Forbidden') as never;
    if (result.kind === 'administrator-disabled')
      return problem(c, 403, 'administrator-disabled', 'Administrator disabled') as never;
    if (result.kind !== 'success')
      return problem(c, 500, 'internal-error', 'Internal Server Error') as never;
    return c.json(result.value, 200);
  });
  router.openapi(adminAdministratorInvitationCreateRoute, async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const runtime = requestIdentityRuntime(c, override);
    const rejected = guardCookieMutation(c, runtime, 'private, no-store');
    if (rejected !== null) return rejected as never;
    const session = await runtime.resolveAdministratorSessionContext(
      c.req.raw.headers,
      c.get('requestId'),
    );
    if (session === null) return administratorSessionProblem(c) as never;
    const result = await createAdministratorInvitation({
      db: c.env.DB,
      runtime,
      actorId: session.administrator.id,
      headers: c.req.raw.headers,
      body: c.req.valid('json'),
      idempotencyKey: c.req.header('idempotency-key'),
      requestId: c.get('requestId'),
      ...(options.administratorMessageScheduler === undefined
        ? {}
        : { schedule: options.administratorMessageScheduler }),
    });
    if (result.kind === 'conflict')
      return problem(c, 409, 'email-conflict', 'Administrator email is already reserved') as never;
    if (result.kind === 'precondition-required')
      return problem(c, 428, 'precondition-required', 'Idempotency-Key required') as never;
    if (result.kind === 'idempotency-key-reused')
      return problem(c, 409, 'idempotency-key-reused', 'Idempotency key reused') as never;
    if (result.kind === 'delivery-scheduling-failed')
      return problem(c, 503, 'delivery-scheduling-failed', 'Message scheduling failed') as never;
    if (result.kind === 'forbidden') return problem(c, 403, 'forbidden', 'Forbidden') as never;
    if (result.kind === 'administrator-disabled')
      return problem(c, 403, 'administrator-disabled', 'Administrator disabled') as never;
    if (result.kind !== 'success')
      return problem(c, 500, 'internal-error', 'Internal Server Error') as never;
    return c.json(result.value, 201);
  });

  router.openapi(createFirstAdministratorRoute, async (c) => {
    c.header('Cache-Control', 'no-store');
    const effective = resolveEffectiveConfig({
      environment: c.env.ENVIRONMENT,
      runtime: { ...c.env },
    });
    const authorization = await authorizeFirstAdministratorWithServiceKey({
      request: c.req.raw,
      config: {
        environment: effective.environment,
        destination: effective.config.FIRST_ADMINISTRATOR_DESTINATION,
        serviceKey: c.env.SERVICE_KEY ?? '',
      },
    });
    if (authorization === 'disabled') {
      return problem(
        c,
        503,
        'service-unavailable',
        'First Administrator creation is disabled',
        undefined,
        'no-store',
      );
    }
    if (authorization === 'forbidden') {
      return problem(
        c,
        403,
        'forbidden',
        'Forbidden',
        'A valid service key at the canonical destination is required.',
        'no-store',
      );
    }
    const runtime = requestIdentityRuntime(c, override);
    const result = await createFirstAdministratorWithServiceKey({
      db: c.env.DB,
      runtime,
      body: c.req.valid('json'),
      requestId: c.get('requestId'),
    });
    if (result.kind === 'created') return c.json(result.value, 201);
    if (result.kind === 'already-initialized') {
      return problem(
        c,
        409,
        'admin-already-bootstrapped',
        'Initial Administrator setup is closed',
        undefined,
        'no-store',
      );
    }
    if (result.kind === 'conflicting-legacy-state') {
      return problem(
        c,
        409,
        'admin-bootstrap-state-conflict',
        'Initial Administrator state requires review',
        undefined,
        'no-store',
      );
    }
    if (result.kind === 'password-policy-violation') {
      return c.json(
        createPasswordPolicyProblemDetails(result.failure, new URL(c.req.url).pathname),
        400,
        { 'Content-Type': PROBLEM_JSON, 'Cache-Control': 'no-store' },
      );
    }
    if (result.kind === 'password-confirmation-mismatch') {
      return problem(
        c,
        400,
        'bad-request',
        'Password confirmation does not match',
        undefined,
        'no-store',
      );
    }
    if (result.kind === 'email-password-disabled') {
      return problem(
        c,
        403,
        'email-password-disabled',
        'Email/password authentication is disabled',
        undefined,
        'no-store',
      );
    }
    return problem(c, 500, 'internal-error', 'Internal Server Error', undefined, 'no-store');
  });
  router.openapi(adminAdministratorInvitationResendRoute, async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const runtime = requestIdentityRuntime(c, override);
    const rejected = guardCookieMutation(c, runtime, 'private, no-store');
    if (rejected !== null) return rejected as never;
    const session = await runtime.resolveAdministratorSessionContext(
      c.req.raw.headers,
      c.get('requestId'),
    );
    if (session === null) return administratorSessionProblem(c) as never;
    const result = await resendAdministratorInvitation({
      db: c.env.DB,
      runtime,
      actorId: session.administrator.id,
      headers: c.req.raw.headers,
      id: c.req.valid('param').invitationId,
      idempotencyKey: c.req.header('idempotency-key'),
      requestId: c.get('requestId'),
      ...(options.administratorMessageScheduler === undefined
        ? {}
        : { schedule: options.administratorMessageScheduler }),
    });
    if (result.kind === 'cooldown-active') {
      c.header('Retry-After', String(result.retryAfter));
      return problem(c, 429, 'cooldown-active', 'Invitation resend cooldown active') as never;
    }
    if (result.kind === 'delivery-scheduling-failed')
      return problem(c, 503, 'delivery-scheduling-failed', 'Message scheduling failed') as never;
    if (result.kind === 'not-found')
      return problem(c, 404, 'invitation-not-found', 'Invitation not found') as never;
    if (result.kind === 'conflict')
      return problem(c, 409, 'invalid-transition', 'Invitation is not pending') as never;
    if (result.kind === 'precondition-required')
      return problem(c, 428, 'precondition-required', 'Idempotency-Key required') as never;
    if (result.kind === 'idempotency-key-reused')
      return problem(c, 409, 'idempotency-key-reused', 'Idempotency key reused') as never;
    if (result.kind === 'forbidden') return problem(c, 403, 'forbidden', 'Forbidden') as never;
    if (result.kind === 'administrator-disabled')
      return problem(c, 403, 'administrator-disabled', 'Administrator disabled') as never;
    if (result.kind !== 'success')
      return problem(c, 500, 'internal-error', 'Internal Server Error') as never;
    return c.json(result.value, 202);
  });
  router.openapi(adminAdministratorInvitationCancelRoute, async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const runtime = requestIdentityRuntime(c, override);
    const rejected = guardCookieMutation(c, runtime, 'private, no-store');
    if (rejected !== null) return rejected as never;
    const session = await runtime.resolveAdministratorSessionContext(
      c.req.raw.headers,
      c.get('requestId'),
    );
    if (session === null) return administratorSessionProblem(c) as never;
    const result = await cancelAdministratorInvitation({
      db: c.env.DB,
      runtime,
      actorId: session.administrator.id,
      headers: c.req.raw.headers,
      id: c.req.valid('param').invitationId,
      ifMatch: c.req.header('if-match'),
      idempotencyKey: c.req.header('idempotency-key'),
      requestId: c.get('requestId'),
    });
    if (result.kind === 'precondition-required')
      return problem(c, 428, 'precondition-required', 'If-Match required') as never;
    if (result.kind === 'idempotency-key-reused')
      return problem(c, 409, 'idempotency-key-reused', 'Idempotency key reused') as never;
    if (result.kind === 'stale-revision')
      return problem(c, 412, 'stale-revision', 'Invitation revision is stale') as never;
    if (result.kind === 'not-found')
      return problem(c, 404, 'invitation-not-found', 'Invitation not found') as never;
    if (result.kind === 'conflict')
      return problem(c, 409, 'invalid-transition', 'Invitation is not pending') as never;
    if (result.kind === 'forbidden') return problem(c, 403, 'forbidden', 'Forbidden') as never;
    if (result.kind === 'administrator-disabled')
      return problem(c, 403, 'administrator-disabled', 'Administrator disabled') as never;
    if (result.kind !== 'success')
      return problem(c, 500, 'internal-error', 'Internal Server Error') as never;
    c.header('ETag', result.etag ?? `"${String(result.value.revision)}"`);
    return c.json(result.value, 200);
  });

  // The strict Zod deletion status contract runs only after resolving and
  // authorizing an Administrator. Authenticated request-validation failures
  // are then written to the Event Ledger by the owning deletion command.
  router.use('/admin/users/*/deletion-requests/*/status', async (c, next) => {
    if (c.req.method !== 'PUT') return next();
    const context = c as unknown as IdentityContext;
    const runtime = requestIdentityRuntime(context, override);
    c.header('Cache-Control', 'private, no-store');
    const rejected = guardCookieMutation(context, runtime, 'private, no-store');
    if (rejected !== null) return rejected;
    const session = await runtime.resolveAdministratorSessionContext(
      c.req.raw.headers,
      c.get('requestId'),
    );
    if (session === null) return administratorSessionProblem(context);
    const authorizationFailure = await authorizeReaderDeletionRequestActor({
      db: c.env.DB,
      runtime,
      administratorId: session.administrator.id,
      headers: c.req.raw.headers,
      requestId: c.get('requestId'),
    });
    if (authorizationFailure !== null) {
      return readerDeletionRequestProblem(context, authorizationFailure);
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      body = undefined;
    }
    const parsed = AdminReaderDeletionRequestStatusSchema.safeParse(body);
    if (parsed.success) return next();
    const outcome = await rejectInvalidReaderDeletionNote({
      db: c.env.DB,
      runtime,
      administratorId: session.administrator.id,
      headers: c.req.raw.headers,
      requestId: c.get('requestId'),
    });
    return readerDeletionRequestProblem(context, outcome);
  });

  // Direct-browser consumer transport (spec #164, ADR-0013): credentialed
  // CORS is applied to the public consumer identity operations only. It is a
  // browser permission boundary; mutation authorization stays with
  // `guardCookieMutation`. Administrative routes are deliberately excluded.
  const consumerCors = createConsumerCorsMiddleware();
  const accountPhotoCors = createConsumerCorsMiddleware(ACCOUNT_PHOTO_CORS_ALLOWED_METHODS);
  for (const path of CONSUMER_CORS_PATHS) {
    router.use(
      path,
      path === '/account-photo' || path === '/account-photo/*' ? accountPhotoCors : consumerCors,
    );
  }

  router.openapi(accountDetailsRoute, async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const runtime = requestIdentityRuntime(c, override);
    const result = await createAccountDetailsOperations(runtime, c.env.DB).read(c.req.raw.headers);
    if (result.kind === 'unauthenticated') {
      return problem(c, 401, 'unauthenticated', 'Unauthenticated');
    }
    if (result.kind === 'internal-error') {
      return problem(c, 500, 'internal-error', 'Internal Server Error');
    }
    if (result.value.image?.startsWith('/v1/account-photo/')) {
      const availability = await createAccountPhotoOperations({
        runtime,
        db: c.env.DB,
        files: c.env.FILES,
        background: (task) => {
          c.executionCtx.waitUntil(task);
        },
      }).availability(c.req.raw.headers, result.value.image);
      if (availability === 'unauthenticated') {
        return problem(
          c,
          401,
          'unauthenticated',
          'Unauthenticated',
          undefined,
          'private, no-store',
        );
      }
      if (availability === 'service-unavailable') {
        return problem(
          c,
          503,
          'service-unavailable',
          'Service Unavailable',
          undefined,
          'private, no-store',
        );
      }
      if (availability === 'missing') return c.json({ ...result.value, image: null }, 200);
    }
    return c.json(result.value, 200);
  });

  router.openapi(updateAccountDetailsRoute, async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const runtime = requestIdentityRuntime(c, override);
    const rejected = guardCookieMutation(c, runtime, 'private, no-store');
    if (rejected !== null) return rejected;
    const patch = c.req.valid('json');
    const accountDetails = createAccountDetailsOperations(runtime, c.env.DB);
    const updateDetails = () => accountDetails.update(c.req.raw.headers, patch);
    const result =
      patch.image === undefined
        ? await updateDetails()
        : await createAccountPhotoOperations({
            runtime,
            db: c.env.DB,
            files: c.env.FILES,
            ...(options.accountPhotoLockTiming === undefined
              ? {}
              : { lockTiming: options.accountPhotoLockTiming }),
            background: (task) => {
              c.executionCtx.waitUntil(task);
            },
          }).updateAccountDetailsImage(
            c.req.raw.headers,
            patch.image,
            () =>
              options.accountDetailsImageUpdater === undefined
                ? updateDetails()
                : options.accountDetailsImageUpdater(updateDetails),
            undefined,
            () => Promise.resolve({ kind: 'success', cookies: [] }),
          );
    if (result.kind === 'unauthenticated') {
      return problem(c, 401, 'unauthenticated', 'Unauthenticated');
    }
    if (result.kind === 'bad-request') return problem(c, 400, 'bad-request', 'Bad Request');
    if (result.kind === 'internal-error') {
      return problem(c, 500, 'internal-error', 'Internal Server Error');
    }
    if (result.kind === 'conflict') return problem(c, 409, 'conflict', 'Conflict');
    if (result.kind === 'service-unavailable') {
      return problem(c, 503, 'service-unavailable', 'Service Unavailable');
    }
    if ('cookies' in result) {
      forwardSessionCookies(c, result.cookies);
      return c.body(null, 204);
    }
    return problem(c, 500, 'internal-error', 'Internal Server Error');
  });

  router.openapi(uploadAccountPhotoRoute, async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const runtime = requestIdentityRuntime(c, override);
    const rejected = guardCookieMutation(c, runtime, 'private, no-store');
    if (rejected !== null) return rejected;
    const result = await createAccountPhotoOperations({
      runtime,
      db: c.env.DB,
      files: c.env.FILES,
      ...(options.accountPhotoLockTiming === undefined
        ? {}
        : { lockTiming: options.accountPhotoLockTiming }),
      ...(options.accountPhotoReferenceWriter === undefined
        ? {}
        : { referenceWriter: options.accountPhotoReferenceWriter }),
      background: (task) => {
        c.executionCtx.waitUntil(task);
      },
    }).upload(
      c.req.raw.headers,
      c.req.raw.body,
      c.req.header('content-type'),
      c.req.header('content-length'),
    );
    if (result.kind === 'unauthenticated') {
      return problem(c, 401, 'unauthenticated', 'Unauthenticated', undefined, 'private, no-store');
    }
    if (result.kind === 'bad-request')
      return problem(c, 400, 'bad-request', 'Bad Request', undefined, 'private, no-store');
    if (result.kind === 'payload-too-large')
      return problem(
        c,
        413,
        'payload-too-large',
        'Payload Too Large',
        undefined,
        'private, no-store',
      );
    if (result.kind === 'conflict')
      return problem(c, 409, 'conflict', 'Conflict', undefined, 'private, no-store');
    if (result.kind === 'service-unavailable')
      return problem(
        c,
        503,
        'service-unavailable',
        'Service Unavailable',
        undefined,
        'private, no-store',
      );
    if (result.kind === 'internal-error')
      return problem(
        c,
        500,
        'internal-error',
        'Internal Server Error',
        undefined,
        'private, no-store',
      );
    if (result.kind !== 'success')
      return problem(
        c,
        500,
        'internal-error',
        'Internal Server Error',
        undefined,
        'private, no-store',
      );
    forwardSessionCookies(c, result.cookies);
    return c.body(null, 204);
  });

  router.openapi(getAccountPhotoRoute, async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const runtime = requestIdentityRuntime(c, override);
    const result = await createAccountPhotoOperations({
      runtime,
      db: c.env.DB,
      files: c.env.FILES,
      background: (task) => {
        c.executionCtx.waitUntil(task);
      },
    }).read(c.req.raw.headers, c.req.valid('param').photoId);
    if (result.kind === 'unauthenticated')
      return problem(c, 401, 'unauthenticated', 'Unauthenticated', undefined, 'private, no-store');
    if (result.kind === 'not-found')
      return problem(c, 404, 'not-found', 'Not Found', undefined, 'private, no-store');
    if (result.kind === 'service-unavailable')
      return problem(
        c,
        503,
        'service-unavailable',
        'Service Unavailable',
        undefined,
        'private, no-store',
      );
    if (result.kind === 'internal-error')
      return problem(
        c,
        500,
        'internal-error',
        'Internal Server Error',
        undefined,
        'private, no-store',
      );
    if (result.kind !== 'success')
      return problem(
        c,
        500,
        'internal-error',
        'Internal Server Error',
        undefined,
        'private, no-store',
      );
    return new Response(result.body, {
      status: 200,
      headers: {
        'Content-Type': result.contentType,
        'Content-Length': String(result.byteLength),
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  });

  router.openapi(deleteAccountPhotoRoute, async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const runtime = requestIdentityRuntime(c, override);
    const rejected = guardCookieMutation(c, runtime, 'private, no-store');
    if (rejected !== null) return rejected;
    const result = await createAccountPhotoOperations({
      runtime,
      db: c.env.DB,
      files: c.env.FILES,
      ...(options.accountPhotoLockTiming === undefined
        ? {}
        : { lockTiming: options.accountPhotoLockTiming }),
      ...(options.accountPhotoReferenceWriter === undefined
        ? {}
        : { referenceWriter: options.accountPhotoReferenceWriter }),
      background: (task) => {
        c.executionCtx.waitUntil(task);
      },
    }).remove(c.req.raw.headers);
    if (result.kind === 'unauthenticated')
      return problem(c, 401, 'unauthenticated', 'Unauthenticated', undefined, 'private, no-store');
    if (result.kind === 'conflict')
      return problem(c, 409, 'conflict', 'Conflict', undefined, 'private, no-store');
    if (result.kind === 'service-unavailable')
      return problem(
        c,
        503,
        'service-unavailable',
        'Service Unavailable',
        undefined,
        'private, no-store',
      );
    if (result.kind === 'internal-error')
      return problem(
        c,
        500,
        'internal-error',
        'Internal Server Error',
        undefined,
        'private, no-store',
      );
    if (result.kind !== 'success')
      return problem(
        c,
        500,
        'internal-error',
        'Internal Server Error',
        undefined,
        'private, no-store',
      );
    forwardSessionCookies(c, result.cookies);
    return c.body(null, 204);
  });

  router.openapi(registerRoute, async (c) => {
    const runtime = requestIdentityRuntime(c, override);
    const rejected = guardCookieMutation(c, runtime);
    if (rejected !== null) {
      return rejected;
    }
    const credentialOperations = createCredentialOperations({ runtime, db: c.env.DB });
    const result = await credentialOperations.register(c.req.valid('json'), c.req.raw.headers);
    return result.kind === 'failure'
      ? credentialProblem(c, result.failure)
      : c.json(result.value, 201);
  });

  router.openapi(loginRoute, async (c) => {
    const runtime = requestIdentityRuntime(c, override);
    const rejected = guardCookieMutation(c, runtime);
    if (rejected !== null) {
      return rejected;
    }
    const credentialOperations = createCredentialOperations({ runtime, db: c.env.DB });
    const result = await credentialOperations.login(c.req.valid('json'), c.req.raw.headers);
    if (result.kind === 'failure') return credentialProblem(c, result.failure);
    forwardSessionCookies(c, result.cookies);
    return c.json(result.value, 200);
  });

  router.openapi(readerJwtPasswordLoginRoute, async (c) => {
    const noStore = 'private, no-store';
    c.header('Cache-Control', noStore);
    const runtime = requestIdentityRuntime(c, override);
    const rejected = guardCookieMutation(c, runtime, noStore);
    if (rejected !== null) return rejected;

    const operations = createCredentialOperations({ runtime, db: c.env.DB });
    const login = await operations.login(c.req.valid('json'), c.req.raw.headers);
    if (login.kind === 'failure') return credentialProblem(c, login.failure, noStore);

    try {
      // Reuse Better Auth's normal email/password verification and its
      // authoritative Reader session. The internal cookie is only a bridge
      // between the existing login operation and session lookup; it is never
      // forwarded to the consumer.
      const cookie = login.cookies
        .map((value) => value.split(';', 1)[0]?.trim())
        .filter((value): value is string => value !== undefined && value.length > 0)
        .join('; ');
      const session = await runtime.authentication().api.getSession({
        headers: new Headers({ cookie }),
        query: { disableCookieCache: true },
      });
      if (session?.user.id !== login.value.id) {
        return problem(c, 500, 'internal-error', 'Internal Server Error', undefined, noStore);
      }
      const credentials = await issueReaderJwtCredentials({
        db: c.env.DB,
        identity: { sessionId: session.session.id, userId: session.user.id },
        config: runtime.readerJwtConfig(),
      });
      if (credentials === null) {
        return problem(c, 401, 'invalid-credentials', 'Invalid credentials', undefined, noStore);
      }
      return c.json(credentials, 200, { 'Cache-Control': noStore });
    } catch {
      return problem(c, 500, 'internal-error', 'Internal Server Error', undefined, noStore);
    }
  });

  router.openapi(verifyEmailRoute, async (c) => {
    c.header('Cache-Control', 'no-store');
    const runtime = requestIdentityRuntime(c, override);
    const request = c.req.valid('json');
    const emailChange = await completeReaderEmailChange({
      db: c.env.DB,
      runtime,
      token: request.token,
      requestId: c.get('requestId'),
    });
    if (emailChange.kind === 'completed') return c.json({ emailVerified: true as const }, 200);
    if (emailChange.kind === 'active-deletion-request') {
      return problem(
        c,
        409,
        'active-deletion-request',
        'Reader deletion is under review',
        undefined,
        'no-store',
      );
    }
    if (emailChange.kind === 'verification-invalid') {
      return credentialProblem(c, { kind: 'verification-invalid' }, 'no-store');
    }
    if (emailChange.kind === 'internal-error') {
      return problem(c, 500, 'internal-error', 'Internal Server Error', undefined, 'no-store');
    }
    const credentialOperations = createCredentialOperations({ runtime, db: c.env.DB });
    const result = await credentialOperations.verifyEmail(request, c.req.raw.headers);
    return result.kind === 'failure'
      ? credentialProblem(c, result.failure, 'no-store')
      : c.json(result.value, 200, { 'Cache-Control': 'no-store' });
  });

  router.openapi(requestVerificationRoute, async (c) => {
    const credentialOperations = createCredentialOperations({
      runtime: requestIdentityRuntime(c, override),
      db: c.env.DB,
    });
    const result = await credentialOperations.requestVerification(
      c.req.valid('json'),
      c.req.raw.headers,
    );
    return result.kind === 'failure'
      ? credentialProblem(c, result.failure)
      : c.json(result.value, 202);
  });

  router.openapi(requestPasswordResetRoute, async (c) => {
    const credentialOperations = createCredentialOperations({
      runtime: requestIdentityRuntime(c, override),
      db: c.env.DB,
    });
    const result = await credentialOperations.requestPasswordReset(
      c.req.valid('json'),
      c.req.raw.headers,
    );
    return result.kind === 'failure'
      ? credentialProblem(c, result.failure)
      : c.json(result.value, 202);
  });

  router.openapi(checkPasswordResetRoute, async (c) => {
    const credentialOperations = createCredentialOperations({
      runtime: requestIdentityRuntime(c, override),
      db: c.env.DB,
    });
    const result = await credentialOperations.checkPasswordReset(c.req.valid('json'));
    if (result.kind === 'failure') {
      return credentialProblem(c, result.failure, 'no-store');
    }
    return c.json(result.value, 200, { 'Cache-Control': 'no-store' });
  });

  router.openapi(resetPasswordRoute, async (c) => {
    const credentialOperations = createCredentialOperations({
      runtime: requestIdentityRuntime(c, override),
      db: c.env.DB,
    });
    const result = await credentialOperations.resetPassword(c.req.valid('json'), c.req.raw.headers);
    return result.kind === 'failure'
      ? credentialProblem(c, result.failure)
      : c.json(result.value, 200);
  });

  router.openapi(currentUserRoute, async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const runtime = requestIdentityRuntime(c, override);
    const session = await runtime.resolveSessionContext(c.req.raw.headers, c.get('requestId'));
    if (session === null) {
      return problem(c, 401, 'unauthenticated', 'Unauthenticated');
    }
    return c.json(session.user, 200);
  });

  router.openapi(signOutRoute, async (c) => {
    const runtime = requestIdentityRuntime(c, override);
    const rejected = guardCookieMutation(c, runtime);
    if (rejected !== null) {
      return rejected;
    }
    const credentialOperations = createCredentialOperations({
      runtime,
      db: c.env.DB,
    });
    const result = await credentialOperations.signOut(c.req.raw.headers);
    // Sign-out forwards clearing cookies even when the engine reports a
    // recoverable failure.
    forwardSessionCookies(c, result.cookies);
    return result.kind === 'failure'
      ? credentialProblem(c, result.failure)
      : c.json(result.value, 200);
  });

  // Reader State issue/refresh (spec #195, ticket #196, ADR-0013). The live
  // HttpOnly session is resolved authoritatively (expiry/revocation aware,
  // cookie cache bypassed) before any token handling; the same operation
  // serves initial issue and renewal. All responses are private, no-store.
  router.openapi(readerStateRoute, async (c) => {
    const noStore = 'private, no-store';
    const runtime = requestIdentityRuntime(c, override);
    const rejected = guardCookieMutation(c, runtime, noStore);
    if (rejected !== null) {
      return rejected;
    }
    const result = await createReaderStateOperations(runtime).issue(
      c.req.raw.headers,
      c.get('requestId'),
    );
    if (result.kind === 'internal-error') {
      return problem(c, 500, 'internal-error', 'Internal Server Error', undefined, noStore);
    }
    if (result.kind === 'unauthenticated') {
      return problem(c, 401, 'unauthenticated', 'Unauthenticated', undefined, noStore);
    }
    return c.json(result.value, 200, {
      'Content-Type': 'application/json',
      'Cache-Control': noStore,
    });
  });

  // Consumer verification-key publication (spec #150, ADR-0013). Only public
  // asymmetric key material is ever projected here; private keys stay in D1
  // behind the engine encryption facility. Successful responses carry bounded
  // public caching; failures are never cached.
  router.openapi(consumerJwksRoute, async (c) => {
    const runtime = requestIdentityRuntime(c, override);
    const result = await createReaderStateOperations(runtime).publishJwks(c.req.raw.headers);
    if (result.kind === 'internal-error') {
      return problem(c, 500, 'internal-error', 'Internal Server Error', undefined, 'no-store');
    }
    return c.json(result.value, 200, {
      'Content-Type': 'application/json',
      'Cache-Control': `public, max-age=${CONSUMER_JWKS_CACHE_MAX_AGE_SECONDS.toString()}`,
    });
  });

  router.openapi(authConfigRoute, async (c) => {
    const runtime = requestIdentityRuntime(c, override);
    const policy = runtime.authPolicy;
    let effectivePasswordPolicy: Awaited<ReturnType<typeof readEffectivePasswordPolicy>>;
    try {
      effectivePasswordPolicy = await readEffectivePasswordPolicy(c.env.DB, policy.passwordPolicy);
    } catch {
      return problem(c, 503, 'service-unavailable', 'Service Unavailable', undefined, 'no-store');
    }
    return c.json(
      {
        capabilities: {
          registration: policy.registrationEnabled,
          emailPassword: policy.emailPasswordEnabled,
          emailVerification: policy.requireEmailVerification,
          passwordReset: policy.emailPasswordEnabled,
        },
        passwordPolicy: effectivePasswordPolicy.policy,
        googleLogin: policy.googleLogin,
        googleRedirect: policy.googleRedirect,
      },
      200,
      { 'Cache-Control': 'no-store' },
    );
  });

  router.openapi(googleLoginNonceRoute, async (c) => {
    c.header('Cache-Control', 'no-store');
    const runtime = requestIdentityRuntime(c, override);
    if (!runtime.authPolicy.googleLogin.enabled) {
      return problem(c, 404, 'not-found', 'Not Found', undefined, 'no-store');
    }
    const rejected = guardCookieMutation(c, runtime, 'no-store');
    if (rejected !== null) return rejected;
    try {
      const outcome = await createGoogleLoginNonce({
        db: c.env.DB,
        browserBinding: cookieValue(c.req.raw.headers, GOOGLE_LOGIN_BROWSER_COOKIE),
      });
      c.header(
        'Set-Cookie',
        googleBrowserBindingCookie(
          outcome.browserBinding,
          new URL(c.req.url).protocol === 'https:',
        ),
        { append: true },
      );
      return c.json(outcome.value, 200, { 'Cache-Control': 'no-store' });
    } catch {
      return problem(c, 500, 'internal-error', 'Internal Server Error', undefined, 'no-store');
    }
  });

  router.openapi(googleLoginRoute, async (c) => {
    c.header('Cache-Control', 'no-store');
    const runtime = requestIdentityRuntime(c, override);
    const googleLogin = runtime.authPolicy.googleLogin;
    if (!googleLogin.enabled) {
      return problem(c, 404, 'not-found', 'Not Found', undefined, 'no-store');
    }
    const rejected = guardCookieMutation(c, runtime, 'no-store');
    if (rejected !== null) return rejected;
    const result = await completeGoogleLogin({
      db: c.env.DB,
      credential: c.req.valid('json').credential,
      browserBinding: cookieValue(c.req.raw.headers, GOOGLE_LOGIN_BROWSER_COOKIE),
      clientId: googleLogin.clientId,
      ...(options.googleCredentialKeyResolver === undefined
        ? {}
        : { keyResolver: options.googleCredentialKeyResolver }),
      headers: c.req.raw.headers,
      issueReaderSession: async (credential, headers) => {
        const response = await runtime.authentication().api.issueGoogleReaderSession({
          body: {
            subject: credential.subject,
            email: credential.email,
            emailVerified: credential.emailVerified,
            hostedDomain: credential.hostedDomain,
          },
          headers,
          asResponse: true,
        });
        const outcome = (await response
          .clone()
          .json()
          .catch(() => null)) as { readonly kind?: string } | null;
        if (response.ok && outcome?.kind === 'verification-required' && credential.email !== null) {
          const delivery = await runtime.authentication().api.sendVerificationEmail({
            body: { email: credential.email },
            headers,
            asResponse: true,
          });
          if (!delivery.ok) return new Response(null, { status: 500 });
        }
        return response;
      },
    });
    if (result.kind === 'invalid-credential') {
      return problem(c, 401, 'invalid-credentials', 'Unauthenticated', undefined, 'no-store');
    }
    if (result.kind === 'internal-error') {
      return problem(c, 500, 'internal-error', 'Internal Server Error', undefined, 'no-store');
    }
    forwardSessionCookies(c, result.cookies);
    c.header(
      'Set-Cookie',
      `${GOOGLE_LOGIN_BROWSER_COOKIE}=; HttpOnly; SameSite=Lax; Path=/v1/auth/google; Max-Age=0${
        new URL(c.req.url).protocol === 'https:' ? '; Secure' : ''
      }`,
      { append: true },
    );
    return c.json(result.value, 200, { 'Cache-Control': 'no-store' });
  });

  router.openapi(googleReaderJwtNonceRoute, async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const runtime = requestIdentityRuntime(c, override);
    if (!runtime.authPolicy.googleLogin.enabled) {
      return problem(c, 404, 'not-found', 'Not Found', undefined, 'private, no-store');
    }
    const rejected = guardCookieMutation(c, runtime, 'private, no-store');
    if (rejected !== null) return rejected;
    try {
      const outcome = await createGoogleLoginNonce({ db: c.env.DB });
      return c.json(
        {
          nonce: outcome.value.nonce,
          loginVerifier: outcome.browserBinding,
          expiresInSeconds: outcome.value.expiresInSeconds,
        },
        200,
        { 'Cache-Control': 'private, no-store' },
      );
    } catch {
      return problem(
        c,
        500,
        'internal-error',
        'Internal Server Error',
        undefined,
        'private, no-store',
      );
    }
  });

  router.openapi(googleReaderJwtLoginRoute, async (c) => {
    const noStore = 'private, no-store';
    c.header('Cache-Control', noStore);
    const runtime = requestIdentityRuntime(c, override);
    const googleLogin = runtime.authPolicy.googleLogin;
    if (!googleLogin.enabled) {
      return problem(c, 404, 'not-found', 'Not Found', undefined, noStore);
    }
    const rejected = guardCookieMutation(c, runtime, noStore);
    if (rejected !== null) return rejected;

    const issuedIdentity: {
      value: { readonly sessionId: string; readonly userId: string } | null;
    } = { value: null };
    const result = await completeGoogleLogin({
      db: c.env.DB,
      credential: c.req.valid('json').credential,
      browserBinding: c.req.valid('json').loginVerifier,
      clientId: googleLogin.clientId,
      ...(options.googleCredentialKeyResolver === undefined
        ? {}
        : { keyResolver: options.googleCredentialKeyResolver }),
      headers: c.req.raw.headers,
      issueReaderSession: async (credential, headers) => {
        const response = await runtime.authentication().api.issueGoogleReaderSession({
          body: {
            subject: credential.subject,
            email: credential.email,
            emailVerified: credential.emailVerified,
            hostedDomain: credential.hostedDomain,
            sessionMode: 'jwt',
          },
          headers,
          asResponse: true,
        });
        const payload: unknown = await response
          .clone()
          .json()
          .catch(() => null);
        const issued = IssuedReaderJwtSessionSchema.safeParse(payload);
        if (response.ok && issued.success) {
          issuedIdentity.value = { sessionId: issued.data.sessionId, userId: issued.data.userId };
          return Response.json({ kind: 'authenticated' }, { status: response.status });
        }
        const outcome = z.object({ kind: z.string() }).loose().safeParse(payload);
        if (
          response.ok &&
          outcome.success &&
          outcome.data.kind === 'verification-required' &&
          credential.email !== null
        ) {
          const delivery = await runtime.authentication().api.sendVerificationEmail({
            body: { email: credential.email },
            headers,
            asResponse: true,
          });
          if (!delivery.ok) return new Response(null, { status: 500 });
        }
        return response;
      },
    });
    if (result.kind === 'invalid-credential') {
      return problem(c, 401, 'invalid-credentials', 'Unauthenticated', undefined, noStore);
    }
    if (result.kind === 'internal-error') {
      return problem(c, 500, 'internal-error', 'Internal Server Error', undefined, noStore);
    }
    if (result.value.kind !== 'authenticated') {
      return c.json(result.value, 200, { 'Cache-Control': noStore });
    }
    if (issuedIdentity.value === null) {
      return problem(c, 500, 'internal-error', 'Internal Server Error', undefined, noStore);
    }
    try {
      const credentials = await issueReaderJwtCredentials({
        db: c.env.DB,
        identity: issuedIdentity.value,
        config: runtime.readerJwtConfig(),
      });
      if (credentials === null) {
        return problem(c, 401, 'invalid-credentials', 'Unauthenticated', undefined, noStore);
      }
      return c.json({ kind: 'authenticated' as const, ...credentials }, 200, {
        'Cache-Control': noStore,
      });
    } catch {
      return problem(c, 500, 'internal-error', 'Internal Server Error', undefined, noStore);
    }
  });

  router.openapi(readerJwtRefreshRoute, async (c) => {
    const noStore = 'private, no-store';
    c.header('Cache-Control', noStore);
    const runtime = requestIdentityRuntime(c, override);
    const rejected = guardCookieMutation(c, runtime, noStore);
    if (rejected !== null) return rejected;
    try {
      const credentials = await rotateReaderJwtCredentials({
        db: c.env.DB,
        refreshToken: c.req.valid('json').refreshToken,
        config: runtime.readerJwtConfig(),
      });
      if (credentials === null) {
        return problem(c, 401, 'invalid-credentials', 'Unauthenticated', undefined, noStore);
      }
      return c.json(credentials, 200, { 'Cache-Control': noStore });
    } catch {
      return problem(c, 500, 'internal-error', 'Internal Server Error', undefined, noStore);
    }
  });

  router.openapi(readerJwtLogoutRoute, async (c) => {
    const noStore = 'private, no-store';
    c.header('Cache-Control', noStore);
    const runtime = requestIdentityRuntime(c, override);
    const rejected = guardCookieMutation(c, runtime, noStore);
    if (rejected !== null) return rejected;
    try {
      const revoked = await revokeReaderJwtSession({
        db: c.env.DB,
        refreshToken: c.req.valid('json').refreshToken,
      });
      if (!revoked) {
        return problem(c, 401, 'invalid-credentials', 'Unauthenticated', undefined, noStore);
      }
      return c.json({ kind: 'signed-out' as const }, 200, { 'Cache-Control': noStore });
    } catch {
      return problem(c, 500, 'internal-error', 'Internal Server Error', undefined, noStore);
    }
  });

  router.openapi(googleRedirectStartRoute, async (c) => {
    c.header('Cache-Control', 'no-store');
    const runtime = requestIdentityRuntime(c, override, options.googleCredentialKeyResolver);
    if (!runtime.authPolicy.googleRedirect.enabled) {
      return problem(c, 404, 'not-found', 'Not Found', undefined, 'no-store');
    }
    const rejected = guardCookieMutation(c, runtime, 'no-store');
    if (rejected !== null) return rejected;
    const origin = c.req.header('origin');
    if (origin === undefined || c.env.AUTH_GOOGLE_CLIENT_SECRET === undefined) {
      return problem(c, 404, 'not-found', 'Not Found', undefined, 'no-store');
    }
    const result = await beginGoogleRedirect({
      context: c,
      runtime,
      origin,
      verifier: c.req.valid('json').verifier,
    });
    if (result.kind === 'forbidden')
      return problem(c, 403, 'forbidden', 'Forbidden', undefined, 'no-store');
    if (result.kind === 'internal-error') {
      return problem(c, 500, 'internal-error', 'Internal Server Error', undefined, 'no-store');
    }
    return c.json({ authorizationUrl: result.authorizationUrl }, 200, {
      'Cache-Control': 'no-store',
    });
  });

  router.openapi(googleRedirectNavigationRoute, async (c) => {
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    const runtime = requestIdentityRuntime(c, override, options.googleCredentialKeyResolver);
    if (!runtime.authPolicy.googleRedirect.enabled) {
      return problem(c, 404, 'not-found', 'Not Found', undefined, 'no-store');
    }
    const rejected = guardCookieMutation(c, runtime, 'no-store');
    if (rejected !== null) return rejected;
    const origin = c.req.header('origin');
    if (
      origin === undefined ||
      origin === 'null' ||
      c.env.AUTH_GOOGLE_CLIENT_SECRET === undefined
    ) {
      return problem(c, 403, 'forbidden', 'Forbidden', undefined, 'no-store');
    }
    const result = await beginGoogleRedirect({
      context: c,
      runtime,
      origin,
      verifier: c.req.valid('form').verifier,
    });
    if (result.kind === 'forbidden')
      return problem(c, 403, 'forbidden', 'Forbidden', undefined, 'no-store');
    if (result.kind === 'internal-error') {
      return problem(c, 500, 'internal-error', 'Internal Server Error', undefined, 'no-store');
    }
    return c.redirect(result.authorizationUrl, 303);
  });

  router.openapi(googleRedirectCallbackRoute, async (c) => {
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    const runtime = requestIdentityRuntime(c, override, options.googleCredentialKeyResolver);
    if (!runtime.authPolicy.googleRedirect.enabled) {
      return problem(c, 404, 'not-found', 'Not Found', undefined, 'no-store');
    }
    let effectiveConfig: ReturnType<typeof resolveEffectiveConfig>['config'];
    try {
      effectiveConfig = resolveEffectiveConfig({
        environment: c.env.ENVIRONMENT,
        runtime: { ...c.env },
      }).config;
    } catch {
      return problem(c, 500, 'internal-error', 'Internal Server Error', undefined, 'no-store');
    }
    if (
      effectiveConfig.AUTH_GOOGLE_REDIRECT_URI !==
      `${new URL(c.req.url).origin}/v1/auth/google/callback`
    ) {
      return problem(c, 400, 'bad-request', 'Bad Request', undefined, 'no-store');
    }
    const query = c.req.valid('query');
    if (query.iss !== undefined && query.iss !== 'https://accounts.google.com') {
      return problem(c, 400, 'bad-request', 'Bad Request', undefined, 'no-store');
    }
    if (query.state === undefined)
      return problem(c, 400, 'bad-request', 'Bad Request', undefined, 'no-store');
    const completed = await runtime.authentication().api.completeGoogleRedirectOAuth({
      query: { state: query.state },
      body: {
        state: query.state,
        ...(query.code === undefined ? {} : { code: query.code }),
        ...(query.error === undefined ? {} : { error: query.error }),
      },
      headers: c.req.raw.headers,
      asResponse: true,
    });
    forwardResponseCookies(c, completed);
    const payload: unknown = await completed.json().catch(() => null);
    const parsed = GoogleRedirectOAuthResultSchema.safeParse(payload);
    if (!parsed.success) {
      return problem(c, 400, 'bad-request', 'Bad Request', undefined, 'no-store');
    }
    const outcome = parsed.data;
    if (outcome.kind === 'invalid-attempt') {
      return problem(c, 400, 'bad-request', 'Bad Request', undefined, 'no-store');
    }
    if (outcome.kind === 'invalid-credential') {
      await consumeGoogleRedirectAttempt({ db: c.env.DB, state: query.state });
      return problem(c, 401, 'invalid-credentials', 'Unauthenticated', undefined, 'no-store');
    }
    const attempt = await consumeGoogleRedirectAttempt({ db: c.env.DB, state: query.state });
    if (new URL(outcome.completionUrl).origin !== attempt?.consumerOrigin) {
      return problem(c, 400, 'bad-request', 'Bad Request', undefined, 'no-store');
    }
    if (
      !isGoogleRedirectCompletionUrlRegistered(
        effectiveConfig.AUTH_GOOGLE_CONSUMER_REDIRECTS,
        outcome.completionUrl,
      )
    ) {
      return problem(c, 400, 'bad-request', 'Bad Request', undefined, 'no-store');
    }
    let result: GoogleRedirectResult = 'cancelled';
    let code: string | null = null;
    if (outcome.kind === 'verified-identity') {
      const issued = await runtime.authentication().api.issueGoogleReaderSession({
        body: { ...outcome.identity, sessionMode: 'jwt' },
        headers: c.req.raw.headers,
        asResponse: true,
      });
      const issuedPayload: unknown = await issued
        .clone()
        .json()
        .catch(() => null);
      const sessionResult = z
        .object({
          kind: z.enum([
            'authenticated',
            'verification-required',
            'account-exists',
            'registration-disabled',
          ]),
          sessionId: z.string().optional(),
          userId: z.string().optional(),
        })
        .safeParse(issuedPayload);
      if (!issued.ok || !sessionResult.success)
        return problem(c, 500, 'internal-error', 'Internal Server Error', undefined, 'no-store');
      result = sessionResult.data.kind;
      if (result === 'authenticated') {
        if (sessionResult.data.sessionId === undefined || sessionResult.data.userId === undefined) {
          return problem(c, 500, 'internal-error', 'Internal Server Error', undefined, 'no-store');
        }
        code = await issueGoogleRedirectCode({
          db: c.env.DB,
          attemptId: query.state,
          consumerOrigin: attempt.consumerOrigin,
          verifierDigest: attempt.verifierDigest,
          sessionId: sessionResult.data.sessionId,
        });
        if (code === null)
          return problem(c, 500, 'internal-error', 'Internal Server Error', undefined, 'no-store');
      }
      if (result === 'verification-required' && outcome.identity.email !== null) {
        const delivery = await runtime.authentication().api.sendVerificationEmail({
          body: { email: outcome.identity.email },
          headers: c.req.raw.headers,
          asResponse: true,
        });
        if (!delivery.ok)
          return problem(c, 500, 'internal-error', 'Internal Server Error', undefined, 'no-store');
      }
    }
    const response = c.redirect(googleLoginResultUrl(outcome.completionUrl, result, code), 302);
    response.headers.set('Cache-Control', 'no-store');
    response.headers.set('Referrer-Policy', 'no-referrer');
    return response;
  });

  router.openapi(googleRedirectCodeExchangeRoute, async (c) => {
    const noStore = 'private, no-store';
    c.header('Cache-Control', noStore);
    const runtime = requestIdentityRuntime(c, override, options.googleCredentialKeyResolver);
    if (!runtime.authPolicy.googleRedirect.enabled) {
      return problem(c, 404, 'not-found', 'Not Found', undefined, noStore);
    }
    const rejected = guardCookieMutation(c, runtime, noStore);
    if (rejected !== null) return rejected;
    const origin = c.req.header('origin');
    if (origin === undefined) {
      return problem(c, 401, 'invalid-credentials', 'Unauthenticated', undefined, noStore);
    }
    const effective = resolveEffectiveConfig({
      environment: c.env.ENVIRONMENT,
      runtime: { ...c.env },
    });
    if (
      googleRedirectCompletionUrl(effective.config.AUTH_GOOGLE_CONSUMER_REDIRECTS, origin) === null
    ) {
      return problem(c, 401, 'invalid-credentials', 'Unauthenticated', undefined, noStore);
    }
    const sessionId = await consumeGoogleRedirectCode({
      db: c.env.DB,
      ...c.req.valid('json'),
      consumerOrigin: origin,
    });
    if (sessionId === null) {
      return problem(c, 401, 'invalid-credentials', 'Unauthenticated', undefined, noStore);
    }
    try {
      const session = await c.env.DB.prepare('SELECT user_id AS userId FROM session WHERE id = ?')
        .bind(sessionId)
        .first<{ readonly userId: string }>();
      if (session === null) {
        return problem(c, 401, 'invalid-credentials', 'Unauthenticated', undefined, noStore);
      }
      const credentials = await issueReaderJwtCredentials({
        db: c.env.DB,
        identity: { sessionId, userId: session.userId },
        config: runtime.readerJwtConfig(),
      });
      if (credentials === null) {
        return problem(c, 401, 'invalid-credentials', 'Unauthenticated', undefined, noStore);
      }
      return c.json(credentials, 200, { 'Cache-Control': noStore });
    } catch {
      return problem(c, 500, 'internal-error', 'Internal Server Error', undefined, noStore);
    }
  });

  router.openapi(googleLinkNonceRoute, async (c) => {
    c.header('Cache-Control', 'no-store');
    const runtime = requestIdentityRuntime(c, override);
    if (!runtime.authPolicy.googleLogin.enabled) {
      return problem(c, 404, 'not-found', 'Not Found', undefined, 'no-store');
    }
    const rejected = guardCookieMutation(c, runtime, 'private, no-store');
    if (rejected !== null) return rejected;
    let session: Awaited<ReturnType<typeof readerSessionBinding>>;
    try {
      session = await readerSessionBinding(runtime, c.req.raw.headers, c.get('requestId'));
    } catch {
      return problem(c, 500, 'internal-error', 'Internal Server Error', undefined, 'no-store');
    }
    if (session === null) {
      return problem(c, 401, 'unauthenticated', 'Unauthenticated', undefined, 'no-store');
    }
    const outcome = await createGoogleLinkNonce({
      db: c.env.DB,
      readerId: session.readerId,
      sessionId: session.sessionId,
    });
    if (outcome.kind === 'unauthenticated') {
      return problem(c, 401, 'unauthenticated', 'Unauthenticated', undefined, 'no-store');
    }
    if (outcome.kind === 'internal-error') {
      return problem(c, 500, 'internal-error', 'Internal Server Error', undefined, 'no-store');
    }
    c.header(
      'Set-Cookie',
      googleLinkBrowserBindingCookie(
        outcome.browserBinding,
        new URL(c.req.url).protocol === 'https:',
      ),
      { append: true },
    );
    return c.json(outcome.value, 200, { 'Cache-Control': 'private, no-store' });
  });

  router.openapi(googleLinkRoute, async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const runtime = requestIdentityRuntime(c, override);
    const googleLogin = runtime.authPolicy.googleLogin;
    if (!googleLogin.enabled) {
      return problem(c, 404, 'not-found', 'Not Found', undefined, 'no-store');
    }
    const rejected = guardCookieMutation(c, runtime, 'private, no-store');
    if (rejected !== null) return rejected;
    let session: Awaited<ReturnType<typeof readerSessionBinding>>;
    try {
      session = await readerSessionBinding(runtime, c.req.raw.headers, c.get('requestId'));
    } catch {
      return problem(c, 500, 'internal-error', 'Internal Server Error', undefined, 'no-store');
    }
    if (session === null) {
      return problem(c, 401, 'unauthenticated', 'Unauthenticated', undefined, 'no-store');
    }
    const result = await completeGoogleIdentityLink({
      db: c.env.DB,
      credential: c.req.valid('json').credential,
      browserBinding: cookieValue(c.req.raw.headers, GOOGLE_LINK_BROWSER_COOKIE),
      readerId: session.readerId,
      sessionId: session.sessionId,
      clientId: googleLogin.clientId,
      ...(options.googleCredentialKeyResolver === undefined
        ? {}
        : { keyResolver: options.googleCredentialKeyResolver }),
    });
    c.header(
      'Set-Cookie',
      clearGoogleLinkBrowserBindingCookie(new URL(c.req.url).protocol === 'https:'),
      { append: true },
    );
    if (result.kind === 'invalid-credential') {
      return problem(c, 401, 'invalid-credentials', 'Unauthenticated', undefined, 'no-store');
    }
    if (result.kind === 'unauthenticated') {
      return problem(c, 401, 'unauthenticated', 'Unauthenticated', undefined, 'no-store');
    }
    if (result.kind === 'identity-unavailable') {
      return problem(
        c,
        409,
        'google-identity-unavailable',
        'Conflict',
        'This Google identity cannot be linked to this Reader.',
        'no-store',
      );
    }
    if (result.kind === 'internal-error') {
      return problem(c, 500, 'internal-error', 'Internal Server Error', undefined, 'no-store');
    }
    return c.json(result.value, 200, { 'Cache-Control': 'private, no-store' });
  });

  router.openapi(adminEffectivePasswordPolicyRoute, async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const runtime = requestIdentityRuntime(c, override);
    const session = await runtime.resolveAdministratorSessionContext(
      c.req.raw.headers,
      c.get('requestId'),
    );
    if (session === null) return administratorSessionProblem(c);
    const reader = createAdminUserReader({
      auth: runtime.administration(),
      db: c.env.DB,
      userId: session.administrator.id,
      headers: c.req.raw.headers,
      emailPasswordEnabled: runtime.authPolicy.emailPasswordEnabled,
      requireEmailVerification: runtime.authPolicy.requireEmailVerification,
      socialProviders: runtime.authPolicy.socialProviders,
      googleLoginEnabled: runtime.authPolicy.googleLogin.enabled,
    });
    const access = await reader.current();
    if (access.kind === 'forbidden')
      return problem(c, 403, 'forbidden', 'Forbidden', 'Administrator access is required.');
    if (access.kind === 'administrator-disabled')
      return problem(c, 403, 'administrator-disabled', 'Administrator disabled');
    try {
      const effective = await readEffectivePasswordPolicy(
        c.env.DB,
        runtime.authPolicy.passwordPolicy,
      );
      return c.json(effective, 200, {
        'Cache-Control': 'private, no-store',
        ETag: `"${String(effective.revision)}"`,
      });
    } catch {
      return problem(
        c,
        503,
        'service-unavailable',
        'Service Unavailable',
        undefined,
        'private, no-store',
      );
    }
  });

  router.openapi(adminSavePasswordPolicyRoute, async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const runtime = requestIdentityRuntime(c, override);
    const rejected = guardCookieMutation(c, runtime, 'private, no-store');
    if (rejected !== null) return rejected;
    const session = await runtime.resolveAdministratorSessionContext(
      c.req.raw.headers,
      c.get('requestId'),
    );
    if (session === null) return administratorSessionProblem(c);
    const reader = createAdminUserReader({
      auth: runtime.administration(),
      db: c.env.DB,
      userId: session.administrator.id,
      headers: c.req.raw.headers,
      emailPasswordEnabled: runtime.authPolicy.emailPasswordEnabled,
      requireEmailVerification: runtime.authPolicy.requireEmailVerification,
      socialProviders: runtime.authPolicy.socialProviders,
      googleLoginEnabled: runtime.authPolicy.googleLogin.enabled,
    });
    const access = await reader.current();
    if (access.kind === 'forbidden')
      return problem(c, 403, 'forbidden', 'Forbidden', 'Administrator access is required.');
    if (access.kind === 'administrator-disabled')
      return problem(c, 403, 'administrator-disabled', 'Administrator disabled');

    const actor = await c.env.DB.prepare('SELECT id, name, email FROM admin_user WHERE id = ?')
      .bind(session.administrator.id)
      .first<{ id: string; name: string; email: string }>();
    if (actor === null) return problem(c, 403, 'administrator-disabled', 'Administrator disabled');
    const outcome = await saveAdminPasswordPolicy({
      db: c.env.DB,
      deploymentPolicy: runtime.authPolicy.passwordPolicy,
      administrator: actor,
      policy: c.req.valid('json'),
      ifMatch: c.req.header('if-match'),
      requestId: c.get('requestId'),
    });
    if (outcome.kind === 'precondition-required')
      return problem(c, 428, 'precondition-required', 'If-Match required');
    if (outcome.kind === 'bad-request') return problem(c, 400, 'bad-request', 'Malformed If-Match');
    if (outcome.kind === 'stale-revision')
      return problem(c, 412, 'stale-revision', 'Password policy revision is stale');
    if (outcome.kind === 'internal-error')
      return problem(c, 500, 'internal-error', 'Internal Server Error');
    c.header('ETag', `"${String(outcome.value.revision)}"`);
    return c.json(outcome.value, 200);
  });

  router.openapi(adminPasswordPolicyHistoryRoute, async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const runtime = requestIdentityRuntime(c, override);
    const session = await runtime.resolveAdministratorSessionContext(
      c.req.raw.headers,
      c.get('requestId'),
    );
    if (session === null) return administratorSessionProblem(c);
    const reader = createAdminUserReader({
      auth: runtime.administration(),
      db: c.env.DB,
      userId: session.administrator.id,
      headers: c.req.raw.headers,
      emailPasswordEnabled: runtime.authPolicy.emailPasswordEnabled,
      requireEmailVerification: runtime.authPolicy.requireEmailVerification,
      socialProviders: runtime.authPolicy.socialProviders,
      googleLoginEnabled: runtime.authPolicy.googleLogin.enabled,
    });
    const access = await reader.current();
    if (access.kind === 'forbidden')
      return problem(c, 403, 'forbidden', 'Forbidden', 'Administrator access is required.');
    if (access.kind === 'administrator-disabled')
      return problem(c, 403, 'administrator-disabled', 'Administrator disabled');
    try {
      return c.json(await readAdminPasswordPolicyHistory(c.env.DB), 200, {
        'Cache-Control': 'private, no-store',
      });
    } catch {
      return problem(
        c,
        503,
        'service-unavailable',
        'Service Unavailable',
        undefined,
        'private, no-store',
      );
    }
  });

  router.openapi(adminPasswordPolicyResetPreviewRoute, async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const runtime = requestIdentityRuntime(c, override);
    const session = await runtime.resolveAdministratorSessionContext(
      c.req.raw.headers,
      c.get('requestId'),
    );
    if (session === null) return administratorSessionProblem(c);
    const reader = createAdminUserReader({
      auth: runtime.administration(),
      db: c.env.DB,
      userId: session.administrator.id,
      headers: c.req.raw.headers,
      emailPasswordEnabled: runtime.authPolicy.emailPasswordEnabled,
      requireEmailVerification: runtime.authPolicy.requireEmailVerification,
      socialProviders: runtime.authPolicy.socialProviders,
      googleLoginEnabled: runtime.authPolicy.googleLogin.enabled,
    });
    const access = await reader.current();
    if (access.kind === 'forbidden')
      return problem(c, 403, 'forbidden', 'Forbidden', 'Administrator access is required.');
    if (access.kind === 'administrator-disabled')
      return problem(c, 403, 'administrator-disabled', 'Administrator disabled');
    const preview = await readAdminPasswordPolicyResetPreview({
      db: c.env.DB,
      deploymentPolicy: runtime.authPolicy.passwordPolicy,
    });
    if (preview.kind === 'not-overridden') return problem(c, 404, 'not-found', 'No saved policy');
    if (preview.kind === 'internal-error')
      return problem(
        c,
        503,
        'service-unavailable',
        'Service Unavailable',
        undefined,
        'private, no-store',
      );
    c.header('ETag', preview.etag);
    return c.json(preview.value, 200, { 'Cache-Control': 'private, no-store' });
  });

  router.openapi(adminPasswordPolicyResetRoute, async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const runtime = requestIdentityRuntime(c, override);
    const rejected = guardCookieMutation(c, runtime, 'private, no-store');
    if (rejected !== null) return rejected;
    const session = await runtime.resolveAdministratorSessionContext(
      c.req.raw.headers,
      c.get('requestId'),
    );
    if (session === null) return administratorSessionProblem(c);
    const reader = createAdminUserReader({
      auth: runtime.administration(),
      db: c.env.DB,
      userId: session.administrator.id,
      headers: c.req.raw.headers,
      emailPasswordEnabled: runtime.authPolicy.emailPasswordEnabled,
      requireEmailVerification: runtime.authPolicy.requireEmailVerification,
      socialProviders: runtime.authPolicy.socialProviders,
      googleLoginEnabled: runtime.authPolicy.googleLogin.enabled,
    });
    const access = await reader.current();
    if (access.kind === 'forbidden')
      return problem(c, 403, 'forbidden', 'Forbidden', 'Administrator access is required.');
    if (access.kind === 'administrator-disabled')
      return problem(c, 403, 'administrator-disabled', 'Administrator disabled');
    const actor = await c.env.DB.prepare('SELECT id, name, email FROM admin_user WHERE id = ?')
      .bind(session.administrator.id)
      .first<{ id: string; name: string; email: string }>();
    if (actor === null) return problem(c, 403, 'administrator-disabled', 'Administrator disabled');
    const outcome = await resetAdminPasswordPolicy({
      db: c.env.DB,
      deploymentPolicy: runtime.authPolicy.passwordPolicy,
      administrator: actor,
      ifMatch: c.req.header('if-match'),
      requestId: c.get('requestId'),
    });
    if (outcome.kind === 'precondition-required')
      return problem(c, 428, 'precondition-required', 'If-Match required');
    if (outcome.kind === 'stale-revision')
      return problem(c, 412, 'stale-revision', 'Policy or deployment values have changed');
    if (outcome.kind === 'internal-error')
      return problem(c, 500, 'internal-error', 'Internal Server Error');
    c.header('ETag', `"${String(outcome.value.revision)}"`);
    return c.json(outcome.value, 200);
  });

  router.openapi(adminMeRoute, async (c) => {
    const runtime = requestIdentityRuntime(c, override);
    const session = await runtime.resolveAdministratorSessionContext(
      c.req.raw.headers,
      c.get('requestId'),
    );
    if (session === null) {
      return administratorSessionProblem(c);
    }
    const reader = createAdminUserReader({
      auth: runtime.administration(),
      db: c.env.DB,
      userId: session.administrator.id,
      headers: c.req.raw.headers,
      emailPasswordEnabled: runtime.authPolicy.emailPasswordEnabled,
      requireEmailVerification: runtime.authPolicy.requireEmailVerification,
      socialProviders: runtime.authPolicy.socialProviders,
      googleLoginEnabled: runtime.authPolicy.googleLogin.enabled,
    });
    const outcome = await reader.current();
    if (outcome.kind === 'forbidden') {
      return problem(c, 403, 'forbidden', 'Forbidden', 'Administrator access is required.');
    }
    if (outcome.kind === 'administrator-disabled') {
      return problem(c, 403, 'administrator-disabled', 'Administrator disabled');
    }
    return c.json(outcome.value, 200);
  });

  router.openapi(adminLoginRoute, async (c) => {
    const runtime = requestIdentityRuntime(c, override);
    const rejected = guardCookieMutation(c, runtime);
    if (rejected !== null) return rejected;
    const result = await createCredentialOperations({
      runtime,
      db: c.env.DB,
      realm: 'administrator',
    }).login(c.req.valid('json'), c.req.raw.headers);
    if (result.kind === 'failure') return credentialProblem(c, result.failure);
    forwardSessionCookies(c, result.cookies);
    return c.json(result.value, 200);
  });

  router.openapi(adminSignOutRoute, async (c) => {
    const runtime = requestIdentityRuntime(c, override);
    const rejected = guardCookieMutation(c, runtime);
    if (rejected !== null) return rejected;
    const result = await createCredentialOperations({
      runtime,
      db: c.env.DB,
      realm: 'administrator',
    }).signOut(c.req.raw.headers);
    forwardSessionCookies(c, result.cookies);
    return result.kind === 'failure'
      ? credentialProblem(c, result.failure)
      : c.json(result.value, 200);
  });

  router.openapi(adminVerifyEmailRoute, async (c) => {
    const result = await createCredentialOperations({
      runtime: requestIdentityRuntime(c, override),
      db: c.env.DB,
      realm: 'administrator',
    }).verifyEmail(c.req.valid('json'), c.req.raw.headers);
    return result.kind === 'failure'
      ? credentialProblem(c, result.failure)
      : c.json(result.value, 200);
  });

  router.openapi(adminRequestVerificationRoute, async (c) => {
    const result = await createCredentialOperations({
      runtime: requestIdentityRuntime(c, override),
      db: c.env.DB,
      realm: 'administrator',
    }).requestVerification(c.req.valid('json'), c.req.raw.headers);
    return result.kind === 'failure'
      ? credentialProblem(c, result.failure)
      : c.json(result.value, 202);
  });

  router.openapi(adminRequestPasswordResetRoute, async (c) => {
    const result = await createCredentialOperations({
      runtime: requestIdentityRuntime(c, override),
      db: c.env.DB,
      realm: 'administrator',
    }).requestPasswordReset(c.req.valid('json'), c.req.raw.headers);
    return result.kind === 'failure'
      ? credentialProblem(c, result.failure)
      : c.json(result.value, 202);
  });

  router.openapi(adminCheckPasswordResetRoute, async (c) => {
    const result = await createCredentialOperations({
      runtime: requestIdentityRuntime(c, override),
      db: c.env.DB,
      realm: 'administrator',
    }).checkPasswordReset(c.req.valid('json'));
    return result.kind === 'failure'
      ? credentialProblem(c, result.failure, 'no-store')
      : c.json(result.value, 200, { 'Cache-Control': 'no-store' });
  });

  router.openapi(adminResetPasswordRoute, async (c) => {
    const result = await createCredentialOperations({
      runtime: requestIdentityRuntime(c, override),
      db: c.env.DB,
      realm: 'administrator',
    }).resetPassword(c.req.valid('json'), c.req.raw.headers);
    return result.kind === 'failure'
      ? credentialProblem(c, result.failure)
      : c.json(result.value, 200);
  });

  router.openapi(adminUsersRoute, async (c) => {
    const runtime = requestIdentityRuntime(c, override);
    const session = await runtime.resolveAdministratorSessionContext(
      c.req.raw.headers,
      c.get('requestId'),
    );
    if (session === null) {
      return administratorSessionProblem(c);
    }
    const reader = createAdminUserReader({
      auth: runtime.administration(),
      db: c.env.DB,
      userId: session.administrator.id,
      headers: c.req.raw.headers,
      emailPasswordEnabled: runtime.authPolicy.emailPasswordEnabled,
      requireEmailVerification: runtime.authPolicy.requireEmailVerification,
      socialProviders: runtime.authPolicy.socialProviders,
      googleLoginEnabled: runtime.authPolicy.googleLogin.enabled,
    });
    const query = c.req.valid('query');
    const outcome = await reader.list({
      limit: query.limit,
      offset: query.offset,
      email: query.email,
    });
    if (outcome.kind === 'forbidden') {
      return problem(c, 403, 'forbidden', 'Forbidden', 'Administrator access is required.');
    }
    if (outcome.kind === 'administrator-disabled') {
      return problem(c, 403, 'administrator-disabled', 'Administrator disabled');
    }
    return c.json(outcome.value, 200);
  });

  router.openapi(adminAdministratorsRoute, async (c) => {
    const runtime = requestIdentityRuntime(c, override);
    const session = await runtime.resolveAdministratorSessionContext(
      c.req.raw.headers,
      c.get('requestId'),
    );
    if (session === null) return administratorSessionProblem(c);
    const outcome = await listAdminAdministrators({
      auth: runtime.administration(),
      db: c.env.DB,
      actorId: session.administrator.id,
      headers: c.req.raw.headers,
      query: c.req.valid('query'),
    });

    if (outcome.kind === 'forbidden') {
      return problem(c, 403, 'forbidden', 'Forbidden', 'Administrator access is required.');
    }
    if (outcome.kind === 'administrator-disabled') {
      return problem(c, 403, 'administrator-disabled', 'Administrator disabled');
    }
    return c.json(outcome.value, 200);
  });

  router.openapi(adminAdministratorDetailRoute, async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const runtime = requestIdentityRuntime(c, override);
    const session = await runtime.resolveAdministratorSessionContext(
      c.req.raw.headers,
      c.get('requestId'),
    );
    if (session === null) return administratorSessionProblem(c);
    const outcome = await getAdminAdministrator({
      auth: runtime.administration(),
      db: c.env.DB,
      actorId: session.administrator.id,
      administratorId: c.req.valid('param').administratorId,
      headers: c.req.raw.headers,
    });
    if (outcome.kind === 'forbidden') {
      return problem(c, 403, 'forbidden', 'Forbidden', 'Administrator access is required.');
    }
    if (outcome.kind === 'administrator-disabled') {
      return problem(c, 403, 'administrator-disabled', 'Administrator disabled');
    }
    if (outcome.kind === 'administrator-not-found') {
      return problem(c, 404, 'administrator-not-found', 'Administrator not found');
    }
    c.header('ETag', `"${String(outcome.value.revision)}"`);
    return c.json(outcome.value, 200);
  });

  router.openapi(adminAdministratorActivityRoute, async (c) => {
    const runtime = requestIdentityRuntime(c, override);
    const session = await runtime.resolveAdministratorSessionContext(
      c.req.raw.headers,
      c.get('requestId'),
    );
    if (session === null) return administratorSessionProblem(c);
    const query = c.req.valid('query');
    const outcome = await readAdminAdministratorActivity({
      auth: runtime.administration(),
      db: c.env.DB,
      actorId: session.administrator.id,
      administratorId: c.req.valid('param').administratorId,
      headers: c.req.raw.headers,
      limit: query.limit,
      cursor: query.cursor,
    });
    if (outcome.kind === 'forbidden') {
      return problem(c, 403, 'forbidden', 'Forbidden', 'Administrator access is required.');
    }
    if (outcome.kind === 'administrator-disabled') {
      return problem(c, 403, 'administrator-disabled', 'Administrator disabled');
    }
    if (outcome.kind === 'administrator-not-found') {
      return problem(c, 404, 'administrator-not-found', 'Administrator not found');
    }
    if (outcome.kind === 'bad-cursor') return problem(c, 400, 'bad-request', 'Bad Request');
    return c.json(outcome.value, 200);
  });

  router.openapi(adminAdministratorAccessRoute, async (c) => {
    const runtime = requestIdentityRuntime(c, override);
    c.header('Cache-Control', 'private, no-store');
    const rejected = guardCookieMutation(c, runtime, 'private, no-store');
    if (rejected !== null) return rejected as never;
    const session = await runtime.resolveAdministratorSessionContext(
      c.req.raw.headers,
      c.get('requestId'),
    );
    if (session === null) return administratorSessionProblem(c) as never;
    const outcome = await setAdminAdministratorAccess({
      auth: runtime.administration(),
      db: c.env.DB,
      actorId: session.administrator.id,
      administratorId: c.req.valid('param').administratorId,
      headers: c.req.raw.headers,
      ifMatch: c.req.header('if-match'),
      request: c.req.valid('json'),
      requestId: c.get('requestId'),
      emailPasswordEnabled: runtime.authPolicy.emailPasswordEnabled,
    });
    if (outcome.kind === 'forbidden') {
      return problem(
        c,
        403,
        'forbidden',
        'Forbidden',
        'Administrator access is required.',
      ) as never;
    }
    if (outcome.kind === 'administrator-disabled') {
      return problem(c, 403, 'administrator-disabled', 'Administrator disabled') as never;
    }
    if (outcome.kind === 'administrator-not-found') {
      return problem(c, 404, 'administrator-not-found', 'Administrator not found') as never;
    }
    if (outcome.kind === 'bad-request') {
      return problem(c, 400, 'bad-request', 'Bad Request') as never;
    }
    if (outcome.kind === 'precondition-required') {
      return problem(c, 428, 'precondition-required', 'Precondition Required') as never;
    }
    if (outcome.kind === 'stale-revision') {
      return problem(c, 412, 'stale-revision', 'Precondition Failed') as never;
    }
    if (outcome.kind === 'self-disable-forbidden') {
      return problem(c, 409, 'self-disable-forbidden', 'Self-disable forbidden') as never;
    }
    if (outcome.kind === 'last-operational-administrator') {
      return problem(
        c,
        409,
        'last-operational-administrator',
        'Last operational Administrator',
      ) as never;
    }
    if (outcome.kind === 'internal-error') {
      return problem(c, 500, 'internal-error', 'Internal Server Error') as never;
    }
    c.header('ETag', `"${String(outcome.value.revision)}"`);
    return c.json(outcome.value, 200);
  });

  async function handleAdministratorMessage(
    c: IdentityContext,
    kind: 'email-verification' | 'password-recovery',
    administratorId: string,
    body: AdminAdministratorMessageRequest,
  ) {
    const runtime = requestIdentityRuntime(c, override);
    c.header('Cache-Control', 'private, no-store');
    const rejected = guardCookieMutation(c, runtime, 'private, no-store');
    if (rejected !== null) return rejected;
    const session = await runtime.resolveAdministratorSessionContext(
      c.req.raw.headers,
      c.get('requestId'),
    );
    if (session === null) return administratorSessionProblem(c);
    const outcome = await requestAdministratorMessage({
      db: c.env.DB,
      runtime,
      ...(options.administratorMessageScheduler === undefined
        ? {}
        : { schedule: options.administratorMessageScheduler }),
      actorId: session.administrator.id,
      administratorId,
      kind,
      headers: c.req.raw.headers,
      idempotencyKey: c.req.header('idempotency-key'),
      body,
      normalizedPath:
        kind === 'email-verification'
          ? ADMINISTRATOR_EMAIL_VERIFICATION_MESSAGE_PATH
          : ADMINISTRATOR_PASSWORD_RECOVERY_MESSAGE_PATH,
      instancePath: new URL(c.req.url).pathname,
      requestId: c.get('requestId'),
    });
    if (outcome.kind !== 'accepted') return administratorMessageProblem(c, outcome);
    return c.json(outcome.value, outcome.status);
  }

  router.openapi(
    adminAdministratorVerificationMessageRoute,
    (c) =>
      handleAdministratorMessage(
        c,
        'email-verification',
        c.req.valid('param').administratorId,
        c.req.valid('json'),
      ) as never,
  );

  router.openapi(
    adminAdministratorPasswordRecoveryMessageRoute,
    (c) =>
      handleAdministratorMessage(
        c,
        'password-recovery',
        c.req.valid('param').administratorId,
        c.req.valid('json'),
      ) as never,
  );

  router.openapi(adminAuditEventsRoute, async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const runtime = requestIdentityRuntime(c, override);
    const session = await runtime.resolveAdministratorSessionContext(
      c.req.raw.headers,
      c.get('requestId'),
    );
    if (session === null) return administratorSessionProblem(c);
    const outcome = await readAdminAuditEvents({
      auth: runtime.administration(),
      db: c.env.DB,
      administratorId: session.administrator.id,
      headers: c.req.raw.headers,
      query: c.req.valid('query'),
    });
    if (outcome.kind === 'forbidden') {
      return problem(c, 403, 'forbidden', 'Forbidden', 'Administrator access is required.');
    }
    if (outcome.kind === 'administrator-disabled') {
      return problem(c, 403, 'administrator-disabled', 'Administrator disabled');
    }
    if (outcome.kind === 'bad-cursor') return problem(c, 400, 'bad-request', 'Bad Request');
    if (outcome.kind === 'internal-error') {
      return problem(c, 500, 'internal-error', 'Internal Server Error');
    }
    return c.json(outcome.value, 200);
  });

  router.openapi(adminUserDetailRoute, async (c) => {
    const runtime = requestIdentityRuntime(c, override);
    const session = await runtime.resolveAdministratorSessionContext(
      c.req.raw.headers,
      c.get('requestId'),
    );
    if (session === null) {
      return administratorSessionProblem(c);
    }
    const reader = createAdminUserReader({
      auth: runtime.administration(),
      db: c.env.DB,
      userId: session.administrator.id,
      headers: c.req.raw.headers,
      emailPasswordEnabled: runtime.authPolicy.emailPasswordEnabled,
      requireEmailVerification: runtime.authPolicy.requireEmailVerification,
      socialProviders: runtime.authPolicy.socialProviders,
      googleLoginEnabled: runtime.authPolicy.googleLogin.enabled,
    });
    const params = c.req.valid('param');
    const outcome = await reader.get(params.userId);
    if (outcome.kind === 'forbidden') {
      return problem(c, 403, 'forbidden', 'Forbidden', 'Administrator access is required.');
    }
    if (outcome.kind === 'administrator-disabled') {
      return problem(c, 403, 'administrator-disabled', 'Administrator disabled');
    }
    if (outcome.kind === 'not-found') {
      return problem(c, 404, 'reader-not-found', 'Reader not found');
    }
    c.header('ETag', `"${String(outcome.value.revision)}"`);
    return c.json(outcome.value, 200);
  });

  router.openapi(adminReaderActivityRoute, async (c) => {
    const runtime = requestIdentityRuntime(c, override);
    const session = await runtime.resolveAdministratorSessionContext(
      c.req.raw.headers,
      c.get('requestId'),
    );
    if (session === null) return administratorSessionProblem(c);
    const params = c.req.valid('param');
    const query = c.req.valid('query');
    const outcome = await readAdminReaderActivity({
      auth: runtime.administration(),
      db: c.env.DB,
      administratorId: session.administrator.id,
      headers: c.req.raw.headers,
      readerId: params.userId,
      limit: query.limit,
      cursor: query.cursor,
    });
    if (outcome.kind === 'forbidden') {
      return problem(c, 403, 'forbidden', 'Forbidden', 'Administrator access is required.');
    }
    if (outcome.kind === 'administrator-disabled') {
      return problem(c, 403, 'administrator-disabled', 'Administrator disabled');
    }
    if (outcome.kind === 'reader-not-found') {
      return problem(c, 404, 'reader-not-found', 'Reader not found');
    }
    if (outcome.kind === 'bad-cursor') return problem(c, 400, 'bad-request', 'Bad Request');
    return c.json(outcome.value, 200);
  });

  router.openapi(adminReaderSessionsRoute, async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const runtime = requestIdentityRuntime(c, override);
    const session = await runtime.resolveAdministratorSessionContext(
      c.req.raw.headers,
      c.get('requestId'),
    );
    if (session === null) return administratorSessionProblem(c) as never;
    const { userId } = c.req.valid('param');
    const query = c.req.valid('query');
    const outcome = await listAdminReaderSessions({
      auth: runtime.administration(),
      db: c.env.DB,
      administratorId: session.administrator.id,
      headers: c.req.raw.headers,
      readerId: userId,
      limit: query.limit,
      cursor: query.cursor,
      cursorSecret: resolveAuthSecret(c.env),
    });
    if (outcome.kind === 'forbidden') {
      return problem(
        c,
        403,
        'forbidden',
        'Forbidden',
        'Administrator access is required.',
      ) as never;
    }
    if (outcome.kind === 'administrator-disabled') {
      return problem(c, 403, 'administrator-disabled', 'Administrator disabled') as never;
    }
    if (outcome.kind === 'reader-not-found') {
      return problem(c, 404, 'reader-not-found', 'Reader not found') as never;
    }
    if (outcome.kind === 'bad-cursor')
      return problem(c, 400, 'bad-request', 'Bad Request') as never;
    if (outcome.kind === 'internal-error') {
      return problem(c, 500, 'internal-error', 'Internal Server Error') as never;
    }
    return c.json(outcome.value, 200);
  });

  const revokeReaderSession = async (c: IdentityContext, readerId: string, selector?: string) => {
    c.header('Cache-Control', 'private, no-store');
    const runtime = requestIdentityRuntime(c, override);
    const rejected = guardCookieMutation(c, runtime, 'private, no-store');
    if (rejected !== null) return rejected as never;
    const session = await runtime.resolveAdministratorSessionContext(
      c.req.raw.headers,
      c.get('requestId'),
    );
    if (session === null) return administratorSessionProblem(c) as never;
    const outcome =
      selector === undefined
        ? await revokeAllAdminReaderSessions({
            auth: runtime.administration(),
            db: c.env.DB,
            administratorId: session.administrator.id,
            headers: c.req.raw.headers,
            readerId,
            requestId: c.get('requestId'),
            cursorSecret: resolveAuthSecret(c.env),
          })
        : await revokeAdminReaderSession({
            auth: runtime.administration(),
            db: c.env.DB,
            administratorId: session.administrator.id,
            headers: c.req.raw.headers,
            readerId,
            requestId: c.get('requestId'),
            selector,
            cursorSecret: resolveAuthSecret(c.env),
          });
    if (outcome.kind === 'forbidden') {
      return problem(
        c,
        403,
        'forbidden',
        'Forbidden',
        'Administrator access is required.',
      ) as never;
    }
    if (outcome.kind === 'administrator-disabled') {
      return problem(c, 403, 'administrator-disabled', 'Administrator disabled') as never;
    }
    if (outcome.kind === 'reader-not-found') {
      return problem(c, 404, 'reader-not-found', 'Reader not found') as never;
    }
    if (outcome.kind === 'internal-error') {
      return problem(c, 500, 'internal-error', 'Internal Server Error') as never;
    }
    return c.json(outcome.value, 200);
  };

  router.openapi(
    adminReaderSessionRevokeRoute,
    (c) =>
      revokeReaderSession(c, c.req.valid('param').userId, c.req.valid('param').sessionId) as never,
  );
  router.openapi(
    adminReaderSessionsRevokeAllRoute,
    (c) => revokeReaderSession(c, c.req.valid('param').userId) as never,
  );

  router.openapi(adminReaderAccessRoute, async (c) => {
    const runtime = requestIdentityRuntime(c, override);
    c.header('Cache-Control', 'private, no-store');
    const rejected = guardCookieMutation(c, runtime, 'private, no-store');
    if (rejected !== null) return rejected as never;
    const session = await runtime.resolveAdministratorSessionContext(
      c.req.raw.headers,
      c.get('requestId'),
    );
    if (session === null) return administratorSessionProblem(c) as never;
    const outcome = await setReaderAccess({
      db: c.env.DB,
      runtime,
      administratorId: session.administrator.id,
      readerId: c.req.valid('param').userId,
      headers: c.req.raw.headers,
      ifMatch: c.req.header('if-match'),
      body: c.req.valid('json'),
      requestId: c.get('requestId'),
    });
    if (outcome.kind !== 'success') return readerAccessProblem(c, outcome) as never;
    c.header('ETag', `"${String(outcome.value.revision)}"`);
    return c.json(outcome.value, 200);
  });

  router.openapi(adminReaderSocialIdentityUnlinkRoute, async (c) => {
    const runtime = requestIdentityRuntime(c, override);
    c.header('Cache-Control', 'private, no-store');
    const rejected = guardCookieMutation(c, runtime, 'private, no-store');
    if (rejected !== null) return rejected as never;
    const session = await runtime.resolveAdministratorSessionContext(
      c.req.raw.headers,
      c.get('requestId'),
    );
    if (session === null) return administratorSessionProblem(c) as never;
    const params = c.req.valid('param');
    const policy = runtime.authPolicy;
    const outcome = await unlinkReaderSocialIdentity({
      db: c.env.DB,
      runtime,
      administratorId: session.administrator.id,
      readerId: params.userId,
      associationId: params.associationId,
      headers: c.req.raw.headers,
      ifMatch: c.req.header('if-match'),
      idempotencyKey: c.req.header('idempotency-key'),
      requestId: c.get('requestId'),
      emailPasswordEnabled: policy.emailPasswordEnabled,
      requireEmailVerification: policy.requireEmailVerification,
      googleLoginEnabled: policy.googleLogin.enabled,
    });
    if (outcome.kind !== 'success') {
      switch (outcome.kind) {
        case 'forbidden':
          return problem(c, 403, 'forbidden', 'Forbidden') as never;
        case 'administrator-disabled':
          return problem(c, 403, 'administrator-disabled', 'Administrator disabled') as never;
        case 'reader-not-found':
          return problem(c, 404, 'reader-not-found', 'Reader not found') as never;
        case 'bad-request':
          return problem(c, 400, 'bad-request', 'Bad Request') as never;
        case 'precondition-required':
          return problem(c, 428, 'precondition-required', 'Precondition Required') as never;
        case 'stale-revision':
          return problem(c, 412, 'stale-revision', 'Precondition Failed') as never;
        case 'active-deletion-request':
          return problem(
            c,
            409,
            'active-deletion-request',
            'Reader deletion is under review',
          ) as never;
        case 'no-usable-login-method':
          return problem(c, 409, 'no-usable-login-method', 'No usable login method') as never;
        case 'idempotency-key-reused':
          return problem(c, 409, 'idempotency-key-reused', 'Idempotency key reused') as never;
        case 'delivery-scheduling-failed':
          return problem(
            c,
            503,
            'delivery-scheduling-failed',
            'Delivery scheduling failed',
          ) as never;
        case 'internal-error':
          return problem(c, 500, 'internal-error', 'Internal Server Error') as never;
      }
    }
    const key = c.req.header('idempotency-key') ?? '';
    const noticeClaimed =
      outcome.retryPayload !== undefined &&
      (await claimReaderSocialIdentityNotice({
        db: c.env.DB,
        administratorId: session.administrator.id,
        readerId: params.userId,
        idempotencyKey: key,
      }));
    const schedulingResult = noticeClaimed
      ? await runtime.retryReaderMessageScheduling(outcome.retryPayload)
      : 'accepted';
    if (schedulingResult !== 'accepted') {
      if (noticeClaimed) {
        await releaseReaderSocialIdentityNoticeClaim({
          db: c.env.DB,
          administratorId: session.administrator.id,
          readerId: params.userId,
          idempotencyKey: key,
        });
      }
      if (schedulingResult === 'invalid-envelope') {
        return problem(c, 500, 'internal-error', 'Internal Server Error') as never;
      }
      return problem(c, 503, 'delivery-scheduling-failed', 'Delivery scheduling failed') as never;
    }
    if (noticeClaimed) {
      const marked = await markReaderSocialIdentityNoticeScheduled({
        db: c.env.DB,
        administratorId: session.administrator.id,
        readerId: params.userId,
        idempotencyKey: key,
      });
      if (!marked) {
        await markReaderSocialIdentityNoticeDispatched({
          db: c.env.DB,
          administratorId: session.administrator.id,
          readerId: params.userId,
          idempotencyKey: key,
        });
        // Dispatch succeeded. Preserve a durable no-redispatch state without
        // turning an accepted dispatch into a misleading 500.
      }
    }
    c.header('ETag', `"${String(outcome.value.revision)}"`);
    return c.json(outcome.value, 200);
  });

  router.openapi(adminReaderEmailVerificationRoute, async (c) => {
    const runtime = requestIdentityRuntime(c, override);
    c.header('Cache-Control', 'private, no-store');
    const rejected = guardCookieMutation(c, runtime, 'private, no-store');
    if (rejected !== null) return rejected as never;
    const session = await runtime.resolveAdministratorSessionContext(
      c.req.raw.headers,
      c.get('requestId'),
    );
    if (session === null) return administratorSessionProblem(c) as never;
    const outcome = await forceReaderEmailVerification({
      db: c.env.DB,
      runtime,
      administratorId: session.administrator.id,
      readerId: c.req.valid('param').userId,
      headers: c.req.raw.headers,
      ifMatch: c.req.header('if-match'),
      requestId: c.get('requestId'),
    });
    if (outcome.kind !== 'success') return readerEmailProblem(c, outcome) as never;
    c.header('ETag', `"${String(outcome.value.revision)}"`);
    return c.json(outcome.value, 200);
  });

  async function handleReaderMessage(
    c: IdentityContext,
    kind: 'email-verification' | 'password-recovery',
    readerId: string,
    body: AdminReaderMessageRequest,
  ) {
    const runtime = requestIdentityRuntime(c, override);
    c.header('Cache-Control', 'private, no-store');
    const rejected = guardCookieMutation(c, runtime, 'private, no-store');
    if (rejected !== null) return rejected;
    const session = await runtime.resolveAdministratorSessionContext(
      c.req.raw.headers,
      c.get('requestId'),
    );
    if (session === null) return administratorSessionProblem(c);
    const outcome = await requestReaderMessage({
      db: c.env.DB,
      runtime,
      administratorId: session.administrator.id,
      readerId,
      kind,
      headers: c.req.raw.headers,
      idempotencyKey: c.req.header('idempotency-key'),
      body,
      normalizedPath:
        kind === 'email-verification'
          ? READER_EMAIL_VERIFICATION_MESSAGE_PATH
          : READER_PASSWORD_RECOVERY_MESSAGE_PATH,
      instancePath: new URL(c.req.url).pathname,
      requestId: c.get('requestId'),
    });
    if (outcome.kind !== 'accepted') return readerEmailProblem(c, outcome) as never;
    return c.json(outcome.value, 202);
  }

  router.openapi(adminReaderVerificationMessageRoute, (c) => {
    const params = c.req.valid('param');
    return handleReaderMessage(
      c,
      'email-verification',
      params.userId,
      c.req.valid('json'),
    ) as never;
  });

  router.openapi(adminReaderPasswordRecoveryMessageRoute, (c) => {
    const params = c.req.valid('param');
    return handleReaderMessage(c, 'password-recovery', params.userId, c.req.valid('json')) as never;
  });

  router.openapi(adminReaderEmailChangeRoute, async (c) => {
    const runtime = requestIdentityRuntime(c, override);
    c.header('Cache-Control', 'private, no-store');
    const rejected = guardCookieMutation(c, runtime, 'private, no-store');
    if (rejected !== null) return rejected as never;
    const session = await runtime.resolveAdministratorSessionContext(
      c.req.raw.headers,
      c.get('requestId'),
    );
    if (session === null) return administratorSessionProblem(c) as never;
    const params = c.req.valid('param');
    const outcome = await startReaderEmailChange({
      db: c.env.DB,
      runtime,
      administratorId: session.administrator.id,
      readerId: params.userId,
      headers: c.req.raw.headers,
      ifMatch: c.req.header('if-match'),
      idempotencyKey: c.req.header('idempotency-key'),
      body: c.req.valid('json'),
      normalizedPath: READER_EMAIL_CHANGES_PATH,
      instancePath: new URL(c.req.url).pathname,
      requestId: c.get('requestId'),
    });
    if (outcome.kind !== 'success') return readerEmailChangeProblem(c, outcome) as never;
    c.header('ETag', `"${String(outcome.value.accountRevision)}"`);
    return c.json(outcome.value, outcome.status);
  });

  router.openapi(adminReaderEmailChangeMessageRoute, async (c) => {
    const runtime = requestIdentityRuntime(c, override);
    c.header('Cache-Control', 'private, no-store');
    const rejected = guardCookieMutation(c, runtime, 'private, no-store');
    if (rejected !== null) return rejected as never;
    const session = await runtime.resolveAdministratorSessionContext(
      c.req.raw.headers,
      c.get('requestId'),
    );
    if (session === null) return administratorSessionProblem(c) as never;
    const params = c.req.valid('param');
    const outcome = await resendReaderEmailChangeMessage({
      db: c.env.DB,
      runtime,
      administratorId: session.administrator.id,
      readerId: params.userId,
      emailChangeId: params.emailChangeId,
      headers: c.req.raw.headers,
      idempotencyKey: c.req.header('idempotency-key'),
      body: c.req.valid('json'),
      normalizedPath: READER_EMAIL_CHANGE_MESSAGES_PATH,
      instancePath: new URL(c.req.url).pathname,
      requestId: c.get('requestId'),
    });
    if (outcome.kind !== 'success') return readerEmailChangeProblem(c, outcome) as never;
    c.header('ETag', `"${String(outcome.value.revision)}"`);
    return c.json(outcome.value, 202);
  });

  router.openapi(adminReaderEmailChangeCancelRoute, async (c) => {
    const runtime = requestIdentityRuntime(c, override);
    c.header('Cache-Control', 'private, no-store');
    const rejected = guardCookieMutation(c, runtime, 'private, no-store');
    if (rejected !== null) return rejected as never;
    const session = await runtime.resolveAdministratorSessionContext(
      c.req.raw.headers,
      c.get('requestId'),
    );
    if (session === null) return administratorSessionProblem(c) as never;
    const params = c.req.valid('param');
    const outcome = await cancelReaderEmailChange({
      db: c.env.DB,
      runtime,
      administratorId: session.administrator.id,
      readerId: params.userId,
      emailChangeId: params.emailChangeId,
      headers: c.req.raw.headers,
      ifMatch: c.req.header('if-match'),
      idempotencyKey: c.req.header('idempotency-key'),
      normalizedPath: READER_EMAIL_CHANGE_CANCEL_PATH,
      requestId: c.get('requestId'),
    });
    if (outcome.kind !== 'success') return readerEmailChangeProblem(c, outcome) as never;
    c.header('ETag', `"${String(outcome.value.revision)}"`);
    return c.json(outcome.value, 200);
  });

  router.openapi(adminReaderDeletionRequestRoute, async (c) => {
    const runtime = requestIdentityRuntime(c, override);
    c.header('Cache-Control', 'private, no-store');
    const rejected = guardCookieMutation(c, runtime, 'private, no-store');
    if (rejected !== null) return rejected as never;
    const session = await runtime.resolveAdministratorSessionContext(
      c.req.raw.headers,
      c.get('requestId'),
    );
    if (session === null) return administratorSessionProblem(c) as never;
    const params = c.req.valid('param');
    const outcome = await createReaderDeletionRequest({
      db: c.env.DB,
      runtime,
      administratorId: session.administrator.id,
      readerId: params.userId,
      headers: c.req.raw.headers,
      ifMatch: c.req.header('if-match'),
      idempotencyKey: c.req.header('idempotency-key'),
      body: c.req.valid('json'),
      requestId: c.get('requestId'),
    });
    if (outcome.kind !== 'success') return readerDeletionRequestProblem(c, outcome) as never;
    c.header('ETag', `"${String(outcome.value.accountRevision)}"`);
    return c.json(outcome.value, 201);
  });

  router.openapi(adminReaderDeletionInboxRoute, async (c) => {
    const runtime = requestIdentityRuntime(c, override);
    c.header('Cache-Control', 'private, no-store');
    const session = await runtime.resolveAdministratorSessionContext(
      c.req.raw.headers,
      c.get('requestId'),
    );
    if (session === null) return administratorSessionProblem(c);
    const authorization = await authorizeAdministrator({
      auth: runtime.administration(),
      db: c.env.DB,
      administratorId: session.administrator.id,
      headers: c.req.raw.headers,
    });
    if (authorization.kind === 'forbidden') {
      return problem(c, 403, 'forbidden', 'Forbidden', 'Administrator access is required.');
    }
    if (authorization.kind === 'administrator-disabled') {
      return problem(c, 403, 'administrator-disabled', 'Administrator disabled');
    }
    const query = c.req.valid('query');
    const rows = await c.env.DB.prepare(
      `SELECT request.id AS request_id, request.user_id, reader.email, request.state,
              request.created_at
       FROM reader_deletion_request AS request
       INNER JOIN user AS reader ON reader.id = request.user_id
       WHERE request.state = ? AND (reader.role IS NULL OR reader.role <> 'admin')
       ORDER BY request.created_at ASC, request.id ASC
       LIMIT ? OFFSET ?`,
    )
      .bind(query.state, query.limit, query.offset)
      .all<{
        request_id: string;
        user_id: string;
        email: string;
        state: 'pending_review' | 'approved';
        created_at: number;
      }>();
    const totals = await c.env.DB.prepare(
      `SELECT
         (SELECT count(*) FROM reader_deletion_request WHERE state = ?) AS total,
         (SELECT count(*) FROM reader_deletion_request WHERE state = 'pending_review') AS pending_count`,
    )
      .bind(query.state)
      .first<{ total: number; pending_count: number }>();
    return c.json(
      {
        items: rows.results.map((row) => ({
          requestId: row.request_id,
          userId: row.user_id,
          email: row.email,
          state: row.state,
          createdAt: new Date(row.created_at).toISOString(),
        })),
        total: totals?.total ?? 0,
        pendingCount: totals?.pending_count ?? 0,
        limit: query.limit,
        offset: query.offset,
      },
      200,
    );
  });

  router.openapi(adminReaderDeletionRequestStatusRoute, async (c) => {
    const runtime = requestIdentityRuntime(c, override);
    c.header('Cache-Control', 'private, no-store');
    const rejected = guardCookieMutation(c, runtime, 'private, no-store');
    if (rejected !== null) return rejected as never;
    const session = await runtime.resolveAdministratorSessionContext(
      c.req.raw.headers,
      c.get('requestId'),
    );
    if (session === null) return administratorSessionProblem(c) as never;
    const params = c.req.valid('param');
    const outcome = await transitionReaderDeletionRequest({
      db: c.env.DB,
      runtime,
      administratorId: session.administrator.id,
      readerId: params.userId,
      requestId: params.requestId,
      headers: c.req.raw.headers,
      ifMatch: c.req.header('if-match'),
      idempotencyKey: c.req.header('idempotency-key'),
      body: c.req.valid('json'),
      requestIdForAudit: c.get('requestId'),
    });
    if (outcome.kind !== 'success') return readerDeletionRequestProblem(c, outcome) as never;
    c.header('ETag', `"${String(outcome.value.revision)}"`);
    return c.json(outcome.value, 200);
  });

  router.openapi(adminReaderErasureRoute, async (c) => {
    const runtime = requestIdentityRuntime(c, override);
    c.header('Cache-Control', 'private, no-store');
    const rejected = guardCookieMutation(c, runtime, 'private, no-store');
    if (rejected !== null) return rejected as never;
    const session = await runtime.resolveAdministratorSessionContext(
      c.req.raw.headers,
      c.get('requestId'),
    );
    if (session === null) return administratorSessionProblem(c) as never;
    const params = c.req.valid('param');
    let environment: string;
    try {
      environment = readEffectiveEnvironment(c.env);
    } catch {
      environment = 'production';
    }
    const outcome = await eraseReader({
      db: c.env.DB,
      files: c.env.FILES,
      environment,
      runtime,
      administratorId: session.administrator.id,
      readerId: params.userId,
      requestId: params.requestId,
      headers: c.req.raw.headers,
      ifMatch: c.req.header('if-match'),
      idempotencyKey: c.req.header('idempotency-key'),
      note: c.req.valid('json').note,
    });
    if (outcome.kind !== 'success') return readerErasureProblem(c, outcome) as never;
    return c.json(outcome.value, 200);
  });

  router.openapi(adminUserAccountDetailsRoute, async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const runtime = requestIdentityRuntime(c, override);
    const params = c.req.valid('param');
    const outcome = await createAdminAccountDetailsOperations({ runtime, db: c.env.DB }).get(
      params.userId,
      c.req.raw.headers,
    );
    if (outcome.kind === 'unauthenticated') {
      return administratorSessionProblem(c);
    }
    if (outcome.kind === 'forbidden') {
      return problem(c, 403, 'forbidden', 'Forbidden', 'Administrator access is required.');
    }
    if (outcome.kind === 'administrator-disabled') {
      return problem(c, 403, 'administrator-disabled', 'Administrator disabled');
    }
    if (outcome.kind === 'not-found') {
      return problem(c, 404, 'not-found', 'Not Found', 'No such User.');
    }
    if (outcome.kind === 'bad-request') return problem(c, 400, 'bad-request', 'Bad Request');
    if (outcome.kind === 'internal-error') {
      return problem(c, 500, 'internal-error', 'Internal Server Error');
    }
    if (!('value' in outcome)) {
      return problem(c, 500, 'internal-error', 'Internal Server Error');
    }
    return c.json(outcome.value, 200);
  });

  router.openapi(updateAdminUserAccountDetailsRoute, async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const runtime = requestIdentityRuntime(c, override);
    const rejected = guardCookieMutation(c, runtime, 'private, no-store');
    if (rejected !== null) return rejected;
    const params = c.req.valid('param');
    const adminDetails = createAdminAccountDetailsOperations({ runtime, db: c.env.DB });
    const patch = c.req.valid('json');
    const outcome = await adminDetails.update(params.userId, c.req.raw.headers, patch);
    if (outcome.kind === 'unauthenticated') {
      return administratorSessionProblem(c);
    }
    if (outcome.kind === 'forbidden') {
      return problem(c, 403, 'forbidden', 'Forbidden', 'Administrator access is required.');
    }
    if (outcome.kind === 'administrator-disabled') {
      return problem(c, 403, 'administrator-disabled', 'Administrator disabled');
    }
    if (outcome.kind === 'not-found') {
      return problem(c, 404, 'not-found', 'Not Found', 'No such User.');
    }
    if (outcome.kind === 'bad-request') return problem(c, 400, 'bad-request', 'Bad Request');
    if (outcome.kind === 'internal-error') {
      return problem(c, 500, 'internal-error', 'Internal Server Error');
    }
    if (!('value' in outcome)) {
      return problem(c, 500, 'internal-error', 'Internal Server Error');
    }
    return c.json(outcome.value, 200);
  });

  return router;
}

// Explicit V2 registration transition. Only this no-public-name operation is
// mounted under `/v2`; all accepted Identity operations retain their `/v1`
// contracts and are not duplicated into a generic versioned API router.
export function createIdentityV2Router(options: IdentityRouterOptions = {}) {
  const router = new OpenAPIHono<{ Bindings: Env; Variables: { requestId: string } }>();
  const override = options.authMailer;
  router.use('/auth/register', createConsumerCorsMiddleware());

  router.openapi(registerWithoutNameRoute, async (c) => {
    const runtime = requestIdentityRuntime(c, override);
    const rejected = guardCookieMutation(c, runtime);
    if (rejected !== null) return rejected;
    const credentialOperations = createCredentialOperations({ runtime, db: c.env.DB });
    const result = await credentialOperations.registerWithoutName(
      c.req.valid('json'),
      c.req.raw.headers,
    );
    return result.kind === 'failure'
      ? credentialProblem(c, result.failure)
      : c.json(result.value, 201);
  });

  return router;
}
