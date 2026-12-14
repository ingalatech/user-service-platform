import { createRoute, z } from '@hono/zod-openapi';
import { IdentityProblemDetailsSchema } from './problem.js';
import {
  AdminAdministratorListQuerySchema,
  AdminAdministratorListSchema,
  AdminAdministratorDetailSchema,
  AdminAdministratorParamsSchema,
  AdminAdministratorActivityQuerySchema,
  AdminAdministratorActivitySchema,
  AdminAdministratorAccessRequestSchema,
  AdminAdministratorAccessResultSchema,
  AdminAdministratorInvitationListQuerySchema,
  AdminAdministratorInvitationListSchema,
  AdminAdministratorInvitationCreateSchema,
  AdminAdministratorInvitationSchema,
  AdminAdministratorInvitationMessageSchema,
  PublicAdministratorInvitationInspectRequestSchema,
  PublicAdministratorInvitationInspectSchema,
  PublicAdministratorInvitationAcceptRequestSchema,
  PublicAdministratorInvitationAcceptSchema,
  FirstAdministratorCreateSchema,
  FirstAdministratorCreatedSchema,
  AdminAdministratorMessageRequestSchema,
  AdminAdministratorMessageSchema,
  AdminAuditEventsQuerySchema,
  AdminAuditEventsSchema,
  AdminMeSchema,
  AdminUserDetailParamsSchema,
  AdminUserListQuerySchema,
  AdminUserListSchema,
  AdminReaderDetailSchema,
  AdminReaderActivityQuerySchema,
  AdminReaderActivitySchema,
  AdminReaderSessionsQuerySchema,
  AdminReaderSessionsSchema,
  AdminReaderSessionParamsSchema,
  AdminReaderSessionRevocationSchema,
  AdminReaderEmailVerificationSchema,
  AdminReaderAccessRequestSchema,
  AdminReaderAccessResultSchema,
  AdminReaderMessageRequestSchema,
  AdminReaderMessageSchema,
  AdminReaderEmailChangeRequestSchema,
  AdminReaderEmailChangeParamsSchema,
  AdminReaderEmailChangeCommandSchema,
  AdminReaderEmailChangeSchema,
  AdminReaderEmailChangeCancelSchema,
  AdminReaderEmailChangeMessageSchema,
  AdminReaderDeletionRequestCreateSchema,
  AdminReaderDeletionInboxQuerySchema,
  AdminReaderDeletionInboxSchema,
  AdminReaderDeletionRequestParamsSchema,
  AdminReaderDeletionRequestSchema,
  AdminReaderDeletionRequestStatusSchema,
  AdminReaderDeletionRequestTransitionSchema,
  AdminReaderErasureRequestSchema,
  AdminReaderErasureReceiptSchema,
  AdminReaderSocialIdentityParamsSchema,
  AdminReaderSocialIdentityUnlinkSchema,
  AuthConfigSchema,
  GoogleLoginNonceSchema,
  GoogleLoginNonceRequestSchema,
  GoogleLoginRequestSchema,
  GoogleLoginResultSchema,
  GoogleReaderJwtNonceSchema,
  GoogleReaderJwtLoginRequestSchema,
  GoogleReaderJwtLoginResultSchema,
  ReaderJwtRefreshRequestSchema,
  ReaderJwtRefreshResultSchema,
  ReaderJwtLogoutRequestSchema,
  ReaderJwtLogoutResultSchema,
  GoogleRedirectStartSchema,
  GoogleRedirectStartRequestSchema,
  GoogleRedirectCodeExchangeRequestSchema,
  ReaderJwtCredentialsSchema,
  GoogleLinkNonceRequestSchema,
  GoogleLinkNonceSchema,
  GoogleLinkRequestSchema,
  GoogleLinkResultSchema,
  AdminEffectivePasswordPolicySchema,
  AdminPasswordPolicyEditRequestSchema,
  AdminPasswordPolicySaveResultSchema,
  AdminPasswordPolicyHistorySchema,
  AdminPasswordPolicyResetPreviewSchema,
  AdminPasswordPolicyResetResultSchema,
  CheckPasswordResetRequestSchema,
  CheckPasswordResetResultSchema,
  ConsumerJwksResponseSchema,
  ReaderStateResponseSchema,
  CurrentUserSchema,
  AccountDetailsSchema,
  AccountPhotoIdParamsSchema,
  UpdateAccountDetailsSchema,
  LoginRequestSchema,
  LoginResultSchema,
  RegisterRequestSchema,
  RegisterWithoutNameRequestSchema,
  RegisteredUserSchema,
  RequestPasswordResetRequestSchema,
  RequestPasswordResetResultSchema,
  RequestVerificationRequestSchema,
  RequestVerificationResultSchema,
  ResetPasswordRequestSchema,
  ResetPasswordResultSchema,
  SignOutResultSchema,
  VerifyEmailRequestSchema,
  VerifyEmailResultSchema,
} from './contract.js';

const adminReaderIfMatchHeaders = z
  .object({ 'if-match': z.string().min(1).max(128).optional() })
  .openapi('AdminReaderIfMatchHeaders');

const adminPasswordPolicyIfMatchHeaders = z
  .object({ 'if-match': z.string().min(1).max(128).optional() })
  .openapi('AdminPasswordPolicyIfMatchHeaders');

const adminReaderSocialIdentityHeaders = z
  .object({
    'if-match': z.string().min(1).max(128).optional(),
    'idempotency-key': z.string().min(1).max(128).optional(),
  })
  .openapi('AdminReaderSocialIdentityHeaders');

const adminAdministratorIfMatchHeaders = z
  .object({
    'if-match': z.string().min(1).max(128).optional(),
    'idempotency-key': z.string().min(1).max(128).optional(),
  })
  .openapi('AdminAdministratorIfMatchHeaders');

const adminAdministratorMessageHeaders = z
  .object({ 'idempotency-key': z.string().min(1).max(128).optional() })
  .openapi('AdminAdministratorMessageHeaders');
const adminAdministratorInvitationHeaders = z
  .object({
    'idempotency-key': z
      .string()
      .min(1)
      .max(128)
      .optional()
      .openapi({ param: { in: 'header', required: true } }),
  })
  .openapi('AdminAdministratorInvitationHeaders');
const adminAdministratorInvitationCancelHeaders = z
  .object({
    'if-match': z
      .string()
      .min(1)
      .max(128)
      .optional()
      .openapi({ param: { in: 'header', required: true } }),
    'idempotency-key': z
      .string()
      .min(1)
      .max(128)
      .optional()
      .openapi({ param: { in: 'header', required: true } }),
  })
  .openapi('AdminAdministratorInvitationCancelHeaders');

const invitationProblem = (description: string) => ({
  content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
  description,
});
const adminInvitationListProblems = {
  400: invitationProblem('bad-request: the pagination or state query is invalid.'),
  401: invitationProblem('unauthenticated: no authoritative Administrator session.'),
  403: invitationProblem(
    'forbidden or administrator-disabled: the session is not authorized for administration.',
  ),
  500: invitationProblem('internal-error: the invitation list could not be read.'),
} as const;
const adminInvitationCreateProblems = {
  400: invitationProblem('bad-request: the request body is invalid.'),
  401: invitationProblem('unauthenticated: no authoritative Administrator session.'),
  403: invitationProblem(
    'forbidden or administrator-disabled: the session is not authorized or the request origin is not allowed.',
  ),
  409: invitationProblem(
    'email-conflict: an Administrator or pending invitation already reserves this email; idempotency-key-reused: the key was used with a different request body.',
  ),
  428: invitationProblem('precondition-required: Idempotency-Key is required.'),
  500: invitationProblem('internal-error: the invitation could not be created or audited.'),
  503: invitationProblem(
    'delivery-scheduling-failed: invitation remains pending and the same key may retry scheduling.',
  ),
} as const;
const adminInvitationResendProblems = {
  400: invitationProblem('bad-request: the path, headers, or empty request body is invalid.'),
  401: invitationProblem('unauthenticated: no authoritative Administrator session.'),
  403: invitationProblem(
    'forbidden or administrator-disabled: the session is not authorized or the request origin is not allowed.',
  ),
  404: invitationProblem('invitation-not-found: no invitation exists for this identifier.'),
  409: invitationProblem(
    'invalid-transition: the invitation is not pending; idempotency-key-reused: the key was used with a different request body.',
  ),
  428: invitationProblem('precondition-required: Idempotency-Key is required.'),
  429: {
    ...invitationProblem('cooldown-active: wait before requesting another invitation message.'),
    headers: {
      'Retry-After': {
        description: 'Seconds until this invitation can be resent.',
        schema: { type: 'integer', minimum: 1 },
      },
    },
  },
  500: invitationProblem('internal-error: the resend command could not be audited or completed.'),
  503: invitationProblem(
    'delivery-scheduling-failed: the invitation remains pending and the same idempotency key may be retried.',
  ),
} as const;
const adminInvitationCancelProblems = {
  400: invitationProblem('bad-request: the path or headers are invalid.'),
  401: invitationProblem('unauthenticated: no authoritative Administrator session.'),
  403: invitationProblem(
    'forbidden or administrator-disabled: the session is not authorized or the request origin is not allowed.',
  ),
  404: invitationProblem('invitation-not-found: no invitation exists for this identifier.'),
  409: invitationProblem(
    'invalid-transition: the invitation is not pending; idempotency-key-reused: the key was used with a different request body.',
  ),
  412: invitationProblem(
    'stale-revision: If-Match does not match the current invitation revision.',
  ),
  428: invitationProblem('precondition-required: If-Match and Idempotency-Key are required.'),
  500: invitationProblem(
    'internal-error: the cancellation command could not be audited or completed.',
  ),
} as const;
const publicInvitationInspectProblems = {
  400: invitationProblem('bad-request: the token request is malformed.'),
  404: invitationProblem(
    'verification-invalid: no invitation matches the supplied token. Terminal workflows are returned with their public terminal state.',
  ),
} as const;
const publicInvitationAcceptProblems = {
  400: invitationProblem(
    'bad-request: the name or password confirmation is invalid, or the password does not meet policy.',
  ),
  403: invitationProblem('email-password-disabled: email/password authentication is disabled.'),
  404: invitationProblem(
    'verification-invalid: the invitation token is invalid or its workflow is terminal; those failure cases share this response.',
  ),
  409: invitationProblem('email-conflict: an Administrator already exists for the invited email.'),
  500: invitationProblem('internal-error: the invitation could not be accepted.'),
} as const;

const adminReaderMessageHeaders = z
  .object({ 'idempotency-key': z.string().min(1).max(128).optional() })
  .openapi('AdminReaderMessageHeaders');

const adminReaderEmailChangeCreateHeaders = z
  .object({
    'if-match': z.string().min(1).max(128).optional(),
    'idempotency-key': z.string().min(1).max(128).optional(),
  })
  .openapi('AdminReaderEmailChangeCreateHeaders');

const adminReaderEmailChangeWorkflowHeaders = z
  .object({
    'if-match': z.string().min(1).max(128).optional(),
    'idempotency-key': z.string().min(1).max(128).optional(),
  })
  .openapi('AdminReaderEmailChangeWorkflowHeaders');

const adminReaderDeletionCreateHeaders = z
  .object({
    'if-match': z.string().min(1).max(128).optional(),
    'idempotency-key': z.string().min(1).max(128).optional(),
  })
  .openapi('AdminReaderDeletionCreateHeaders');

const adminReaderDeletionTransitionHeaders = z
  .object({
    'if-match': z.string().min(1).max(128).optional(),
    'idempotency-key': z.string().min(1).max(128).optional(),
  })
  .openapi('AdminReaderDeletionTransitionHeaders');

const adminReaderErasureHeaders = z
  .object({
    'if-match': z.string().min(1).max(128).optional(),
    'idempotency-key': z.string().min(1).max(128).optional(),
  })
  .openapi('AdminReaderErasureHeaders');

const adminReaderCommandResponses = {
  400: {
    content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
    description: 'Invalid command input.',
  },
  401: {
    content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
    description: 'No authoritative Administrator session.',
  },
  403: {
    content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
    description: 'The actor is not allowed to perform the command.',
  },
  404: {
    content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
    description: 'Reader not found.',
  },
  409: {
    content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
    description: 'The command conflicts with current Reader state.',
  },
  412: {
    content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
    description: 'The resource revision is stale.',
  },
  428: {
    content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
    description: 'A required precondition is missing.',
  },
  429: {
    content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
    description: 'The message cooldown is active.',
  },
  500: {
    content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
    description: 'The command could not be audited or completed.',
  },
  503: {
    content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
    description: 'Message scheduling failed after the command was committed.',
  },
} as const;

const adminReaderEmailChangeResponses = {
  400: {
    content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
    description: 'Invalid command input.',
  },
  401: {
    content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
    description: 'No authoritative Administrator session or invalid verification token.',
  },
  403: {
    content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
    description: 'The actor is not allowed to perform the command.',
  },
  404: {
    content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
    description: 'Reader or email-change workflow not found.',
  },
  409: {
    content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
    description: 'The command conflicts with the canonical email or workflow state.',
  },
  412: {
    content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
    description: 'The supplied revision is stale.',
  },
  428: {
    content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
    description: 'A required precondition or idempotency key is missing.',
  },
  429: {
    content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
    description: 'The email-change message cooldown is active.',
  },
  500: {
    content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
    description: 'The command could not be audited or completed.',
  },
  503: {
    content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
    description: 'Message scheduling failed after the workflow was committed.',
  },
} as const;

const adminAdministratorMessageResponses = {
  400: {
    content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
    description: 'Invalid command input.',
  },
  401: {
    content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
    description: 'No authoritative Administrator session.',
  },
  403: {
    content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
    description: 'The actor is not allowed to perform the command.',
  },
  404: {
    content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
    description: 'Administrator not found.',
  },
  409: {
    content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
    description: 'The command conflicts with current Administrator state.',
  },
  428: {
    content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
    description: 'A required Idempotency-Key is missing.',
  },
  429: {
    content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
    description: 'The message cooldown is active.',
    headers: {
      'Retry-After': {
        description: 'Seconds until this message kind can be requested again.',
        schema: { type: 'integer', minimum: 1 },
      },
    },
  },
  500: {
    content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
    description: 'The command could not be audited or completed.',
  },
  503: {
    content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
    description: 'Message scheduling failed after the command was committed.',
  },
} as const;

// Public operation definitions for the identity slice (ticket #10). The
// feature owns paths relative to `/v1/auth`; the application mounts the
// router under `/v1` (ADR-0007). Every failure uses the service-wide RFC 9457
// Problem Details envelope so consumers branch on status + stable `code`.
function problemResponses(description: string): {
  default: {
    content: { 'application/problem+json': { schema: typeof IdentityProblemDetailsSchema } };
    description: string;
  };
} {
  return {
    default: {
      content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
      description,
    },
  };
}

export const registerRoute = createRoute({
  method: 'post',
  path: '/auth/register',
  operationId: 'registerIdentity',
  summary: 'Register an email identity',
  description:
    'Creates an unverified email/password identity when the deployment policy ' +
    'allows registration, and schedules a verification message through the ' +
    'application mail boundary. The account cannot establish a session until ' +
    'verification succeeds while the policy requires verified email.',
  tags: ['identity'],
  request: {
    body: { content: { 'application/json': { schema: RegisterRequestSchema } } },
  },
  responses: {
    201: {
      content: { 'application/json': { schema: RegisteredUserSchema } },
      description: 'The identity was created (unverified).',
    },
    ...problemResponses('Registration failure as RFC 9457 Problem Details.'),
  },
});

export const registerWithoutNameRoute = createRoute({
  method: 'post',
  path: '/auth/register',
  operationId: 'registerIdentityV2',
  summary: 'Register an email identity without a public name',
  description:
    'Creates an unverified email/password identity from email and password only. ' +
    'The full email address is used as Better Auth’s required technical name; ' +
    'Account Details remain unset until explicitly provided through their own operations.',
  tags: ['identity'],
  request: {
    body: { content: { 'application/json': { schema: RegisterWithoutNameRequestSchema } } },
  },
  responses: {
    201: {
      content: { 'application/json': { schema: RegisteredUserSchema } },
      description: 'The identity was created (unverified).',
    },
    ...problemResponses('Registration failure as RFC 9457 Problem Details.'),
  },
});

export const loginRoute = createRoute({
  method: 'post',
  path: '/auth/login',
  operationId: 'loginIdentity',
  summary: 'Establish an email/password session',
  description:
    'Authenticates an email/password identity. While the deployment policy ' +
    'requires verified email, unverified accounts receive a machine-readable ' +
    'verification-required failure instead of a session.',
  tags: ['identity'],
  request: {
    body: { content: { 'application/json': { schema: LoginRequestSchema } } },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: LoginResultSchema } },
      description: 'Authenticated. The session travels in the Set-Cookie header.',
    },
    ...problemResponses('Authentication failure as RFC 9457 Problem Details.'),
  },
});

export const verifyEmailRoute = createRoute({
  method: 'post',
  path: '/auth/verify-email',
  operationId: 'verifyIdentityEmail',
  summary: 'Complete email verification',
  description:
    'Completes either ordinary email verification or an administrative Reader email-change ' +
    'workflow. For email change, the new address is promoted to canonical and verified, all ' +
    'Reader sessions are revoked, and earlier verification, recovery and email-change workflows ' +
    'are invalidated atomically. Clients extract the `token` query parameter from the action URL ' +
    'and submit it here. Invalid or expired actions return the stable `verification-invalid` ' +
    'Problem Details code without revealing token material.',
  tags: ['identity'],
  request: {
    body: { content: { 'application/json': { schema: VerifyEmailRequestSchema } } },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: VerifyEmailResultSchema } },
      description:
        'Ordinary verification completed, or email change atomically promoted and verified the new canonical address while revoking sessions.',
    },
    400: {
      content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
      description: 'Invalid or expired action; stable code `verification-invalid`.',
    },
    409: {
      content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
      description:
        'An active Reader deletion request blocks email-change completion; stable code `active-deletion-request`.',
    },
    500: {
      content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
      description: 'Atomic completion failed; no partial email-change effects are committed.',
    },
    ...problemResponses('Verification failure as RFC 9457 Problem Details.'),
  },
});

export const requestVerificationRoute = createRoute({
  method: 'post',
  path: '/auth/request-verification',
  operationId: 'requestIdentityVerification',
  summary: 'Request a verification message',
  description:
    'Schedules a fresh verification message for an unverified email address ' +
    'without creating duplicate identities. The response is identical ' +
    'whether or not the address is registered, so it cannot be used for ' +
    'account enumeration.',
  tags: ['identity'],
  request: {
    body: { content: { 'application/json': { schema: RequestVerificationRequestSchema } } },
  },
  responses: {
    202: {
      content: { 'application/json': { schema: RequestVerificationResultSchema } },
      description: 'The request was accepted.',
    },
    ...problemResponses('Request failure as RFC 9457 Problem Details.'),
  },
});

export const currentUserRoute = createRoute({
  method: 'get',
  path: '/me',
  operationId: 'getCurrentUser',
  summary: 'Resolve the current User',
  description:
    'Returns the stable application-owned current-User representation for the ' +
    'legacy Reader session cookie or an explicit Reader JWT in Authorization: Bearer. ' +
    'When a Bearer credential is present it is authoritative: invalid or expired ' +
    'Bearer credentials never fall back to cookies. Anonymous or invalid sessions ' +
    'receive the standard unauthenticated Problem Details response.',
  tags: ['identity'],
  responses: {
    200: {
      content: { 'application/json': { schema: CurrentUserSchema } },
      description: 'The authenticated current User.',
    },
    ...problemResponses('Authentication failure as RFC 9457 Problem Details.'),
  },
});

export const accountDetailsRoute = createRoute({
  method: 'get',
  path: '/account-details',
  operationId: 'getAccountDetails',
  summary: 'Read the current User account details',
  description:
    'Returns only the current User’s optional Account Details through the live service session.',
  tags: ['identity'],
  responses: {
    200: {
      content: { 'application/json': { schema: AccountDetailsSchema } },
      description: 'The current User’s Account Details.',
    },
    ...problemResponses('Authentication failure as RFC 9457 Problem Details.'),
  },
});

export const updateAccountDetailsRoute = createRoute({
  method: 'patch',
  path: '/account-details',
  operationId: 'updateAccountDetails',
  summary: 'Partially update the current User account details',
  description: 'Atomically updates only explicitly allowed Account Details for the current User.',
  tags: ['identity'],
  request: { body: { content: { 'application/json': { schema: UpdateAccountDetailsSchema } } } },
  responses: {
    204: { description: 'The Account Details update was committed.' },
    ...problemResponses('Validation or authentication failure as RFC 9457 Problem Details.'),
  },
});

const AccountPhotoBinarySchema = z.string().openapi({
  type: 'string',
  format: 'binary',
});

const accountPhotoBinaryResponses = {
  'image/jpeg': { schema: AccountPhotoBinarySchema },
  'image/png': { schema: AccountPhotoBinarySchema },
  'image/webp': { schema: AccountPhotoBinarySchema },
};

export const uploadAccountPhotoRoute = createRoute({
  method: 'post',
  path: '/account-photo',
  operationId: 'uploadAccountPhoto',
  summary: 'Upload the current User photo',
  description:
    'Streams a JPEG, PNG, or WebP body of at most 2 MiB, 8192 pixels per axis, and 40 megapixels to private object storage. ' +
    'The service validates its bounded container structure and stores only an opaque service-route reference in Identity.',
  tags: ['identity'],
  request: {
    body: {
      required: true,
      content: accountPhotoBinaryResponses,
    },
  },
  responses: {
    204: { description: 'The photo reference was saved for the current User.' },
    ...problemResponses('Validation, authentication, storage or configuration failure.'),
  },
});

export const getAccountPhotoRoute = createRoute({
  method: 'get',
  path: '/account-photo/{photoId}',
  operationId: 'getAccountPhoto',
  summary: 'Read the current User photo',
  description:
    'Streams the referenced private photo only when the live session owns the User and photo reference.',
  tags: ['identity'],
  request: { params: AccountPhotoIdParamsSchema },
  responses: {
    200: {
      content: accountPhotoBinaryResponses,
      description: 'The private photo bytes, streamed with its validated media type.',
    },
    ...problemResponses('Authentication, ownership, object availability or storage failure.'),
  },
});

export const deleteAccountPhotoRoute = createRoute({
  method: 'delete',
  path: '/account-photo',
  operationId: 'deleteAccountPhoto',
  summary: 'Remove the current User photo',
  description: 'Clears the current User photo reference and queues private-object cleanup durably.',
  tags: ['identity'],
  responses: {
    204: { description: 'The current User photo reference was cleared.' },
    ...problemResponses('Authentication or storage failure.'),
  },
});

export const signOutRoute = createRoute({
  method: 'post',
  path: '/auth/sign-out',
  operationId: 'signOutIdentity',
  summary: 'Invalidate the current session',
  description:
    'Invalidates the session carried by the request cookies. Subsequent ' +
    'authenticated-only requests with that session no longer resolve a User.',
  tags: ['identity'],
  responses: {
    200: {
      content: { 'application/json': { schema: SignOutResultSchema } },
      description: 'The session was invalidated.',
    },
    ...problemResponses('Sign-out failure as RFC 9457 Problem Details.'),
  },
});

export const readerStateRoute = createRoute({
  method: 'post',
  path: '/auth/reader-state',
  operationId: 'issueReaderState',
  summary: 'Issue or refresh presentation-only Reader State',
  description:
    'Issues or refreshes short-lived signed Reader State from the ' +
    'live HttpOnly cookie session. The request carries no user, claims, ' +
    'issuer or audience. Reader State holds the opaque subject, stable issuer, ' +
    'Reader-State-specific audience, integer issued/expiry bounds and ' +
    'an empty entitlements list. Expiry never exceeds the live session ' +
    'expiry and is at most 15 minutes. Reader State is for presentation only ' +
    'and never authenticates or authorizes an endpoint. All responses are ' +
    'private, no-store.',
  tags: ['identity'],
  responses: {
    200: {
      content: { 'application/json': { schema: ReaderStateResponseSchema } },
      description: 'The signed Reader State and its integer Unix expiry.',
    },
    ...problemResponses('Issuance failure as RFC 9457 Problem Details.'),
  },
});

export const consumerJwksRoute = createRoute({
  method: 'get',
  path: '/auth/jwks',
  operationId: 'getConsumerJwks',
  summary: 'Publish Reader State verification keys',
  description:
    'Returns the active and retained public asymmetric verification keys as ' +
    'an RFC 7517 JSON Web Key Set. Private key material is never published. ' +
    'Responses carry bounded public caching; verification keys remain ' +
    'available through every outstanding token lifetime plus the documented ' +
    'clock tolerance.',
  tags: ['identity'],
  responses: {
    200: {
      content: { 'application/json': { schema: ConsumerJwksResponseSchema } },
      description: 'The public verification keys.',
    },
    ...problemResponses('Publication failure as RFC 9457 Problem Details.'),
  },
});

export const authConfigRoute = createRoute({
  method: 'get',
  path: '/auth/config',
  operationId: 'getAuthConfig',
  summary: 'Publish effective authentication capabilities and password policy',
  description:
    'Returns deployment-owned authentication capabilities and password creation policy. ' +
    'No secrets or provider configuration are included; the response is never cached.',
  tags: ['identity'],
  responses: {
    200: {
      content: { 'application/json': { schema: AuthConfigSchema } },
      description: 'The effective public authentication configuration.',
    },
    ...problemResponses('Configuration failure as RFC 9457 Problem Details.'),
  },
});

export const googleLoginNonceRoute = createRoute({
  method: 'post',
  path: '/auth/google/nonce',
  operationId: 'createGoogleLoginNonce',
  summary: 'Create a browser-bound one-time nonce for Google login',
  description:
    'Creates a short-lived nonce for a Google Identity Services callback and binds it to an HttpOnly browser cookie. The button and One Tap use this same operation.',
  tags: ['identity'],
  request: {
    body: { content: { 'application/json': { schema: GoogleLoginNonceRequestSchema } } },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: GoogleLoginNonceSchema } },
      description: 'The nonce to pass to Google Identity Services.',
    },
    ...problemResponses('Google login is disabled or the request origin is not authorized.'),
  },
});

export const googleLoginRoute = createRoute({
  method: 'post',
  path: '/auth/google/login',
  operationId: 'loginReaderWithGoogle',
  summary: 'Sign in or register a Reader with a Google Identity Services credential',
  description:
    'Validates a Google ID token and its browser-bound one-use nonce. An eligible linked Reader signs in by Google sub. An eligible existing Reader may be auto-linked only when its local email is verified and Google verifies an authoritative Gmail or Workspace mailbox. Otherwise, a new Reader may be created only when public registration is enabled and Google verified the email. Non-authoritative mailboxes require local verification before access.',
  tags: ['identity'],
  request: {
    body: { content: { 'application/json': { schema: GoogleLoginRequestSchema } } },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: GoogleLoginResultSchema } },
      description: 'The standard Reader session cookie was established.',
    },
    ...problemResponses('Credential, nonce, authorization or session failure.'),
  },
});

export const googleReaderJwtNonceRoute = createRoute({
  method: 'post',
  path: '/auth/google/session/nonce',
  operationId: 'createGoogleReaderJwtLoginNonce',
  summary: 'Create a one-use GIS nonce and verifier for a Reader JWT session',
  description:
    'Creates a short-lived Google Identity Services nonce and client-held verifier. Unlike the legacy cookie login, this contract does not set or require a browser cookie.',
  tags: ['identity'],
  request: {
    body: { content: { 'application/json': { schema: GoogleLoginNonceRequestSchema } } },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: GoogleReaderJwtNonceSchema } },
      description: 'Nonce and verifier for the Google Identity Services response.',
    },
    ...problemResponses('Google login is disabled or the request origin is not authorized.'),
  },
});

export const googleReaderJwtLoginRoute = createRoute({
  method: 'post',
  path: '/auth/google/session',
  operationId: 'loginReaderWithGoogleJwtSession',
  summary: 'Exchange a GIS credential for a Reader JWT session',
  description:
    'Validates Google and the one-use nonce/verifier, applies the existing Reader login and registration rules, and returns a short-lived Bearer JWT plus opaque renewal credential without setting a cookie.',
  tags: ['identity'],
  request: {
    body: { content: { 'application/json': { schema: GoogleReaderJwtLoginRequestSchema } } },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: GoogleReaderJwtLoginResultSchema } },
      description: 'Reader JWT session credentials or a bounded registration outcome.',
    },
    ...problemResponses('Credential, nonce, authorization or session failure.'),
  },
});

export const readerJwtPasswordLoginRoute = createRoute({
  method: 'post',
  path: '/auth/reader-session/login',
  operationId: 'loginReaderWithPasswordJwtSession',
  summary: 'Establish a Reader JWT session with email and password',
  description:
    'Authenticates a verified Reader using the existing email/password policy and returns the same short-lived Bearer JWT and opaque renewal credential as other Reader JWT login methods, without setting a cookie.',
  tags: ['identity'],
  request: {
    body: { content: { 'application/json': { schema: LoginRequestSchema } } },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: ReaderJwtCredentialsSchema } },
      description: 'Reader JWT session credentials.',
    },
    ...problemResponses('Invalid credentials, unverified email or Reader session failure.'),
  },
});

export const readerJwtRefreshRoute = createRoute({
  method: 'post',
  path: '/auth/reader-session/refresh',
  operationId: 'refreshReaderJwtSession',
  summary: 'Rotate a Reader session renewal credential',
  description:
    'Atomically consumes an opaque renewal credential and returns a replacement plus a short-lived Reader Bearer JWT. The live Reader session and access state are checked server-side.',
  tags: ['identity'],
  request: {
    body: { content: { 'application/json': { schema: ReaderJwtRefreshRequestSchema } } },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: ReaderJwtRefreshResultSchema } },
      description: 'Rotated Reader JWT session credentials.',
    },
    ...problemResponses('Renewal credential, Reader session or Reader access state is invalid.'),
  },
});

export const readerJwtLogoutRoute = createRoute({
  method: 'post',
  path: '/auth/reader-session/logout',
  operationId: 'logoutReaderJwtSession',
  summary: 'Revoke a Reader JWT session',
  description:
    'Revokes the Reader session identified by its opaque renewal credential so outstanding Bearer JWTs stop authorizing immediately. It does not sign out the separate legacy cookie session.',
  tags: ['identity'],
  request: {
    body: { content: { 'application/json': { schema: ReaderJwtLogoutRequestSchema } } },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: ReaderJwtLogoutResultSchema } },
      description: 'The Reader JWT session was revoked.',
    },
    ...problemResponses('Renewal credential or Reader session is invalid.'),
  },
});

export const googleRedirectStartRoute = createRoute({
  method: 'post',
  path: '/auth/google/redirect',
  operationId: 'startGoogleReaderRedirectLogin',
  summary: 'Start Google Reader login by OAuth redirect',
  description:
    'Starts a browser-bound Authorization Code flow for the exact Consumer Origin; accepts no return destination.',
  tags: ['identity'],
  request: {
    body: { content: { 'application/json': { schema: GoogleRedirectStartRequestSchema } } },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: GoogleRedirectStartSchema } },
      description: 'Google authorization URL.',
    },
    ...problemResponses(
      'Google redirect login is disabled or the Consumer Origin is not registered.',
    ),
  },
});

export const googleRedirectNavigationRoute = createRoute({
  method: 'post',
  path: '/auth/google/redirect/navigation',
  operationId: 'startGoogleReaderRedirectNavigation',
  summary: 'Start Google Reader login through a browser navigation',
  description:
    'Accepts a top-level form POST from an exact registered Consumer Origin, sets the temporary OAuth state cookie, and redirects to Google. The client-held verifier is accepted only in the form body.',
  tags: ['identity'],
  request: {
    query: z.object({}).strict(),
    body: {
      content: {
        'application/x-www-form-urlencoded': { schema: GoogleRedirectStartRequestSchema },
      },
    },
  },
  responses: {
    303: { description: 'Redirect to the Google authorization endpoint.' },
    ...problemResponses(
      'Google redirect login is disabled or the exact Consumer Origin is not registered.',
    ),
  },
});

export const googleRedirectCallbackRoute = createRoute({
  method: 'get',
  path: '/auth/google/callback',
  operationId: 'completeGoogleReaderRedirectLogin',
  summary: 'Complete Google Reader OAuth redirect login',
  description:
    'Consumes the browser-bound OAuth attempt and redirects only to its registered Consumer completion URL. The optional Google hd callback parameter is ignored for identity authorization; verified ID-token claims remain authoritative.',
  tags: ['identity'],
  request: {
    query: z
      .object({
        code: z.string().max(4096).optional(),
        state: z.string().max(256).optional(),
        error: z.string().max(128).optional(),
        error_description: z.string().max(512).optional(),
        scope: z.string().max(512).optional(),
        authuser: z.string().max(32).optional(),
        prompt: z.string().max(128).optional(),
        iss: z.string().max(128).optional(),
        hd: z.string().max(253).optional().openapi({
          description: 'Optional Google callback hint; not used to authorize identity.',
        }),
      })
      .strict(),
  },
  responses: {
    302: { description: 'Redirect to the registered consumer completion URL.' },
    ...problemResponses(
      'Invalid, expired, reused, or failed OAuth attempt; invalid callbacks never redirect.',
    ),
  },
});

export const googleRedirectCodeExchangeRoute = createRoute({
  method: 'post',
  path: '/auth/google/redirect/exchange',
  operationId: 'exchangeGoogleReaderRedirectCode',
  summary: 'Exchange a Google redirect code for Reader JWT credentials',
  description:
    'Atomically consumes the short-lived code for its registered consumer and client-held verifier, returning the same Reader JWT session contract as GIS.',
  tags: ['identity'],
  request: {
    body: {
      content: { 'application/json': { schema: GoogleRedirectCodeExchangeRequestSchema } },
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: ReaderJwtCredentialsSchema } },
      description: 'Reader JWT session credentials.',
    },
    ...problemResponses('Code, verifier, consumer, or Reader session is invalid or expired.'),
  },
});

export const googleLinkNonceRoute = createRoute({
  method: 'post',
  path: '/auth/google/link/nonce',
  operationId: 'createGoogleLinkNonce',
  summary: 'Create a one-time Google link intent for the current Reader session',
  description:
    'Requires a live Reader session. Creates a short-lived nonce bound to the same Reader, session and browser for an explicit Google identity-link confirmation.',
  tags: ['identity'],
  request: {
    body: { content: { 'application/json': { schema: GoogleLinkNonceRequestSchema } } },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: GoogleLinkNonceSchema } },
      description: 'The nonce to pass to Google Identity Services for explicit linking.',
    },
    ...problemResponses(
      'Google linking is disabled, the Reader session is unavailable, or the request origin is not authorized.',
    ),
  },
});

export const googleLinkRoute = createRoute({
  method: 'post',
  path: '/auth/google/link',
  operationId: 'linkReaderWithGoogle',
  summary: 'Link a Google identity to the current Reader session',
  description:
    'Validates a Google ID token and the one-time intent created by the current Reader session. Adds the verified Google subject only to that same Reader and never changes the Reader email or another association.',
  tags: ['identity'],
  request: {
    body: { content: { 'application/json': { schema: GoogleLinkRequestSchema } } },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: GoogleLinkResultSchema } },
      description: 'The Google identity was linked to this Reader or was already linked to it.',
    },
    ...problemResponses(
      'The Google credential, intent, Reader session or identity reservation is invalid.',
    ),
  },
});

export const adminEffectivePasswordPolicyRoute = createRoute({
  method: 'get',
  path: '/admin/settings/password-policy',
  operationId: 'getAdminEffectivePasswordPolicy',
  summary: 'Read the effective password policy',
  description:
    'Returns the six effective password-creation rules and whether they come from deployment configuration or a saved database policy.',
  tags: ['admin'],
  responses: {
    200: {
      content: { 'application/json': { schema: AdminEffectivePasswordPolicySchema } },
      description: 'The effective password policy and its source.',
      headers: {
        ETag: {
          description: 'The current password policy revision for If-Match updates.',
          schema: { type: 'string' },
        },
      },
    },
    ...problemResponses('Authorization or configuration failure as RFC 9457 Problem Details.'),
  },
});

export const adminSavePasswordPolicyRoute = createRoute({
  method: 'put',
  path: '/admin/settings/password-policy',
  operationId: 'saveAdminPasswordPolicy',
  summary: 'Save the complete password policy',
  description:
    'Saves all six password creation rules with an If-Match revision. The current effective policy and its audit event commit atomically.',
  tags: ['admin'],
  request: {
    headers: adminPasswordPolicyIfMatchHeaders,
    body: { content: { 'application/json': { schema: AdminPasswordPolicyEditRequestSchema } } },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: AdminPasswordPolicySaveResultSchema } },
      description: 'The effective saved policy and its new revision.',
      headers: {
        ETag: {
          description: 'The resulting password policy revision.',
          schema: { type: 'string' },
        },
      },
    },
    ...problemResponses('Validation, authorization, precondition, or persistence failure.'),
  },
});

export const adminPasswordPolicyHistoryRoute = createRoute({
  method: 'get',
  path: '/admin/settings/password-policy/history',
  operationId: 'listAdminPasswordPolicyHistory',
  summary: 'Read password policy change history',
  description: 'Returns private, read-only policy changes with the Administrator actor and time.',
  tags: ['admin'],
  responses: {
    200: {
      content: { 'application/json': { schema: AdminPasswordPolicyHistorySchema } },
      description: 'The audit history of explicitly saved policies.',
    },
    ...problemResponses('Authorization or persistence failure.'),
  },
});

export const adminPasswordPolicyResetPreviewRoute = createRoute({
  method: 'get',
  path: '/admin/settings/password-policy/reset-preview',
  operationId: 'getAdminPasswordPolicyResetPreview',
  summary: 'Preview the deployment password policy before reset',
  description:
    'Returns the exact deployment policy that would become effective, and an ETag covering its values and the current override revision.',
  tags: ['admin'],
  responses: {
    200: {
      content: { 'application/json': { schema: AdminPasswordPolicyResetPreviewSchema } },
      description: 'The deployment policy and override revision to be confirmed.',
      headers: {
        ETag: {
          description:
            'A precondition binding the override revision and all six deployment values.',
          schema: { type: 'string' },
        },
      },
    },
    ...problemResponses('Authorization, override, or configuration failure.'),
  },
});

export const adminPasswordPolicyResetRoute = createRoute({
  method: 'delete',
  path: '/admin/settings/password-policy/override',
  operationId: 'resetAdminPasswordPolicy',
  summary: 'Remove the saved password policy override',
  description:
    'Removes the active override only when If-Match still matches the current override revision and all deployment values shown in the reset preview.',
  tags: ['admin'],
  request: { headers: adminPasswordPolicyIfMatchHeaders },
  responses: {
    200: {
      content: { 'application/json': { schema: AdminPasswordPolicyResetResultSchema } },
      description: 'The deployment policy is effective and the reset is audited.',
      headers: {
        ETag: {
          description: 'The next monotonic password policy revision.',
          schema: { type: 'string' },
        },
      },
    },
    ...problemResponses('Authorization, precondition, or persistence failure.'),
  },
});

export const requestPasswordResetRoute = createRoute({
  method: 'post',
  path: '/auth/request-password-reset',
  operationId: 'requestPasswordReset',
  summary: 'Request password recovery',
  description:
    'Schedules a password-reset message for the account matching the email ' +
    'address without creating identities. The response is identical whether ' +
    'or not the address is registered, so it cannot be used for account ' +
    'enumeration.',
  tags: ['identity'],
  request: {
    body: { content: { 'application/json': { schema: RequestPasswordResetRequestSchema } } },
  },
  responses: {
    202: {
      content: { 'application/json': { schema: RequestPasswordResetResultSchema } },
      description: 'The request was accepted.',
    },
    ...problemResponses('Request failure as RFC 9457 Problem Details.'),
  },
});

export const checkPasswordResetRoute = createRoute({
  method: 'post',
  path: '/auth/check-password-reset',
  operationId: 'checkPasswordReset',
  summary: 'Check a password-reset action',
  description:
    'Checks whether a password-reset token is current without consuming or mutating it. ' +
    'Unknown, expired, and already consumed actions return `valid: false`. Responses never ' +
    'include token material and are never cached.',
  tags: ['identity'],
  request: {
    body: { content: { 'application/json': { schema: CheckPasswordResetRequestSchema } } },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: CheckPasswordResetResultSchema } },
      description: 'Whether the password-reset action is current.',
    },
    ...problemResponses('Check failure as RFC 9457 Problem Details.'),
  },
});

export const resetPasswordRoute = createRoute({
  method: 'post',
  path: '/auth/reset-password',
  operationId: 'resetPassword',
  summary: 'Complete password reset',
  description:
    'Sets a new password from the token delivered by the password-reset ' +
    'action. Reset actions are single use and expire. Successful resets ' +
    'revoke existing sessions. Invalid, expired, reused, or malformed ' +
    'actions fail safely without revealing token material.',
  tags: ['identity'],
  request: {
    body: { content: { 'application/json': { schema: ResetPasswordRequestSchema } } },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: ResetPasswordResultSchema } },
      description: 'The password was reset.',
    },
    ...problemResponses('Reset failure as RFC 9457 Problem Details.'),
  },
});

export const adminMeRoute = createRoute({
  method: 'get',
  path: '/admin/me',
  operationId: 'getAdminMe',
  summary: 'Resolve the current administrator',
  description:
    'Returns the exact administrative representation for the session carried ' +
    'by the request cookies when that session holds User listing/read access. ' +
    'Anonymous or invalid sessions receive the standard unauthenticated ' +
    'Problem Details response; valid non-administrative sessions receive the ' +
    'forbidden Problem Details response. The public `/v1/me` representation ' +
    'is unchanged by this operation.',
  tags: ['admin'],
  responses: {
    200: {
      content: { 'application/json': { schema: AdminMeSchema } },
      description: 'The authenticated administrator.',
    },
    ...problemResponses('Authorization failure as RFC 9457 Problem Details.'),
  },
});

export const adminAdministratorsRoute = createRoute({
  method: 'get',
  path: '/admin/administrators',
  operationId: 'listAdminAdministrators',
  summary: 'List Administrators',
  description:
    'Returns safe application-owned Administrator metadata and access state in ascending email order.',
  tags: ['admin'],
  request: { query: AdminAdministratorListQuerySchema },
  responses: {
    200: {
      content: { 'application/json': { schema: AdminAdministratorListSchema } },
      description: 'The matching Administrators and their total.',
    },
    ...problemResponses('Authorization failure as RFC 9457 Problem Details.'),
  },
});

export const adminAdministratorDetailRoute = createRoute({
  method: 'get',
  path: '/admin/administrators/{administratorId}',
  operationId: 'getAdminAdministrator',
  summary: 'Read one Administrator',
  tags: ['admin'],
  request: { params: AdminAdministratorParamsSchema },
  responses: {
    200: {
      content: { 'application/json': { schema: AdminAdministratorDetailSchema } },
      description: 'The matching Administrator detail.',
    },
    ...problemResponses('Authorization or lookup failure as RFC 9457 Problem Details.'),
  },
});

export const adminAdministratorActivityRoute = createRoute({
  method: 'get',
  path: '/admin/administrators/{administratorId}/activity',
  operationId: 'getAdminAdministratorActivity',
  summary: 'Read Administrator lifecycle activity',
  tags: ['admin'],
  request: {
    params: AdminAdministratorParamsSchema,
    query: AdminAdministratorActivityQuerySchema,
  },
  responses: {
    200: {
      content: { 'application/json': { schema: AdminAdministratorActivitySchema } },
      description: 'The Administrator lifecycle activity page.',
    },
    ...problemResponses('Authorization, lookup, or cursor failure as RFC 9457 Problem Details.'),
  },
});

export const adminAdministratorAccessRoute = createRoute({
  method: 'put',
  path: '/admin/administrators/{administratorId}/access',
  operationId: 'setAdminAdministratorAccess',
  summary: 'Set Administrator access',
  description:
    'Atomically disables or rehabilitates another Administrator using a strong revision precondition.',
  tags: ['admin'],
  request: {
    params: AdminAdministratorParamsSchema,
    headers: adminAdministratorIfMatchHeaders,
    body: { content: { 'application/json': { schema: AdminAdministratorAccessRequestSchema } } },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: AdminAdministratorAccessResultSchema } },
      description: 'The committed Administrator access state.',
    },
    ...adminReaderCommandResponses,
  },
});

export const adminAdministratorInvitationsRoute = createRoute({
  method: 'get',
  path: '/admin/administrator-invitations',
  operationId: 'listAdminAdministratorInvitations',
  summary: 'List Administrator invitations',
  tags: ['admin'],
  request: { query: AdminAdministratorInvitationListQuerySchema },
  responses: {
    200: {
      content: { 'application/json': { schema: AdminAdministratorInvitationListSchema } },
      description: 'Invitation history.',
    },
    ...adminInvitationListProblems,
  },
});
export const adminAdministratorInvitationCreateRoute = createRoute({
  method: 'post',
  path: '/admin/administrator-invitations',
  operationId: 'createAdminAdministratorInvitation',
  summary: 'Create an Administrator invitation',
  tags: ['admin'],
  request: {
    headers: adminAdministratorInvitationHeaders,
    body: { content: { 'application/json': { schema: AdminAdministratorInvitationCreateSchema } } },
  },
  responses: {
    201: {
      content: { 'application/json': { schema: AdminAdministratorInvitationSchema } },
      description: 'Invitation created.',
    },
    ...adminInvitationCreateProblems,
  },
});
// One-time direct creation of the first Administrator (ticket #365). The
// retired Access-authorized invitation emission route is replaced: this
// operation requires the deployment SERVICE_KEY in the Authorization header
// at the exact canonical destination and creates the account directly. No
// invitation, mailbox verification, recovery, or SMTP delivery participates.
export const createFirstAdministratorRoute = createRoute({
  method: 'post',
  path: '/operations/first-administrator',
  operationId: 'createFirstAdministrator',
  summary: 'Create the first Administrator with the service key',
  description:
    'Requires Authorization: Bearer SERVICE_KEY at the exact canonical destination of this deployment. The operator is the account holder, attests mailbox control in the request, and chooses the definitive password. Succeeds only once, while no Administrator exists.',
  tags: ['identity'],
  request: {
    body: { content: { 'application/json': { schema: FirstAdministratorCreateSchema } } },
  },
  responses: {
    201: {
      content: {
        'application/json': { schema: FirstAdministratorCreatedSchema },
      },
      description: 'The first Administrator was created and the bootstrap closed.',
    },
    ...problemResponses('Service key, destination, password policy or initial-state failure.'),
  },
});
export const adminAdministratorInvitationResendRoute = createRoute({
  method: 'post',
  path: '/admin/administrator-invitations/{invitationId}/messages',
  operationId: 'resendAdminAdministratorInvitation',
  summary: 'Resend an Administrator invitation',
  tags: ['admin'],
  request: {
    params: z.object({ invitationId: z.string().min(1).max(128) }),
    headers: adminAdministratorInvitationHeaders,
    body: { content: { 'application/json': { schema: z.object({}).strict() } } },
  },
  responses: {
    202: {
      content: { 'application/json': { schema: AdminAdministratorInvitationMessageSchema } },
      description: 'Invitation mail accepted for scheduling.',
    },
    ...adminInvitationResendProblems,
  },
});
export const adminAdministratorInvitationCancelRoute = createRoute({
  method: 'delete',
  path: '/admin/administrator-invitations/{invitationId}',
  operationId: 'cancelAdminAdministratorInvitation',
  summary: 'Cancel an Administrator invitation',
  tags: ['admin'],
  request: {
    params: z.object({ invitationId: z.string().min(1).max(128) }),
    headers: adminAdministratorInvitationCancelHeaders,
  },
  responses: {
    200: {
      content: { 'application/json': { schema: AdminAdministratorInvitationSchema } },
      description: 'Invitation cancelled.',
    },
    ...adminInvitationCancelProblems,
  },
});
export const publicAdministratorInvitationInspectRoute = createRoute({
  method: 'post',
  path: '/admin/auth/invitations/inspect',
  operationId: 'inspectAdminAdministratorInvitation',
  summary: 'Inspect an Administrator invitation',
  tags: ['identity'],
  request: {
    body: {
      content: {
        'application/json': { schema: PublicAdministratorInvitationInspectRequestSchema },
      },
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: PublicAdministratorInvitationInspectSchema } },
      description: 'Safe invitation status.',
    },
    ...publicInvitationInspectProblems,
  },
});
export const publicAdministratorInvitationAcceptRoute = createRoute({
  method: 'post',
  path: '/admin/auth/invitations/accept',
  operationId: 'acceptAdminAdministratorInvitation',
  summary: 'Accept an Administrator invitation',
  tags: ['identity'],
  request: {
    body: {
      content: { 'application/json': { schema: PublicAdministratorInvitationAcceptRequestSchema } },
    },
  },
  responses: {
    201: {
      content: { 'application/json': { schema: PublicAdministratorInvitationAcceptSchema } },
      description: 'Invitation accepted without creating a session.',
    },
    ...publicInvitationAcceptProblems,
  },
});

export const adminAdministratorVerificationMessageRoute = createRoute({
  method: 'post',
  path: '/admin/administrators/{administratorId}/email-verification/messages',
  operationId: 'requestAdminAdministratorEmailVerificationMessage',
  summary: 'Schedule an Administrator verification message',
  description:
    'Schedules verification for another Administrator, including a disabled account, without ' +
    'changing access or exposing a token, action URL or delivery result.',
  tags: ['admin'],
  request: {
    params: AdminAdministratorParamsSchema,
    headers: adminAdministratorMessageHeaders,
    body: {
      content: { 'application/json': { schema: AdminAdministratorMessageRequestSchema } },
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: AdminAdministratorMessageSchema } },
      description: 'Verification is already complete; no message was sent.',
    },
    202: {
      content: { 'application/json': { schema: AdminAdministratorMessageSchema } },
      description: 'The verification message was accepted for scheduling.',
    },
    ...adminAdministratorMessageResponses,
  },
});

export const adminAdministratorPasswordRecoveryMessageRoute = createRoute({
  method: 'post',
  path: '/admin/administrators/{administratorId}/password-recovery/messages',
  operationId: 'requestAdminAdministratorPasswordRecoveryMessage',
  summary: 'Schedule an Administrator password recovery message',
  description:
    'Schedules normal password recovery for another Administrator with a usable credential, ' +
    'including a disabled account, without changing access or exposing secrets.',
  tags: ['admin'],
  request: {
    params: AdminAdministratorParamsSchema,
    headers: adminAdministratorMessageHeaders,
    body: {
      content: { 'application/json': { schema: AdminAdministratorMessageRequestSchema } },
    },
  },
  responses: {
    202: {
      content: { 'application/json': { schema: AdminAdministratorMessageSchema } },
      description: 'The recovery message was accepted for scheduling.',
    },
    ...adminAdministratorMessageResponses,
  },
});

export const adminAuditEventsRoute = createRoute({
  method: 'get',
  path: '/admin/audit-events',
  operationId: 'listAdminAuditEvents',
  summary: 'Read global Administrative Audit',
  description:
    'Returns allowlisted authenticated Administrator commands newest-first from the Event Ledger. ' +
    'It is distinct from Reader Account Activity and never returns personal or secret data.',
  tags: ['admin'],
  request: { query: AdminAuditEventsQuerySchema },
  responses: {
    200: {
      content: { 'application/json': { schema: AdminAuditEventsSchema } },
      description: 'The filtered Administrative Audit page.',
    },
    400: {
      content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
      description: 'Invalid filters or cursor.',
    },
    401: {
      content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
      description: 'No authoritative Administrator session.',
    },
    403: {
      content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
      description: 'The actor is disabled or lacks Administrator authority.',
    },
    500: {
      content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
      description: 'The audit projection could not be completed.',
    },
    ...problemResponses('Authorization failure as RFC 9457 Problem Details.'),
  },
});

export const adminUsersRoute = createRoute({
  method: 'get',
  path: '/admin/users',
  operationId: 'listAdminUsers',
  summary: 'List Users for administrators',
  description:
    'Returns the stable application-owned administrative User representation ' +
    'in ascending email order with bounded server pagination and optional ' +
    'case-insensitive literal email substring search. Anonymous or invalid ' +
    'sessions receive the standard unauthenticated Problem Details response; ' +
    'valid non-administrative sessions receive the forbidden Problem Details ' +
    'response. The `total` counts all matches before pagination.',
  tags: ['admin'],
  request: {
    query: AdminUserListQuerySchema,
  },
  responses: {
    200: {
      content: { 'application/json': { schema: AdminUserListSchema } },
      description: 'The matching administrative Users and their total.',
    },
    ...problemResponses('Authorization failure as RFC 9457 Problem Details.'),
  },
});

export const adminUserDetailRoute = createRoute({
  method: 'get',
  path: '/admin/users/{userId}',
  operationId: 'getAdminUser',
  summary: 'Read one User for administrators',
  description:
    'Returns the stable application-owned administrative User representation ' +
    'for one opaque identifier. Anonymous or invalid sessions receive the ' +
    'standard unauthenticated Problem Details response; valid ' +
    'non-administrative sessions receive the forbidden Problem Details ' +
    'response even when the identifier does not exist. Authorized missing ' +
    'Users receive the not-found Problem Details response.',
  tags: ['admin'],
  request: {
    params: AdminUserDetailParamsSchema,
  },
  responses: {
    200: {
      content: { 'application/json': { schema: AdminReaderDetailSchema } },
      description: 'The matching administrative User.',
    },
    ...problemResponses('Authorization failure as RFC 9457 Problem Details.'),
  },
});

export const adminReaderActivityRoute = createRoute({
  method: 'get',
  path: '/admin/users/{userId}/activity',
  operationId: 'getAdminReaderActivity',
  summary: 'Read Reader lifecycle activity',
  description:
    'Returns only allowlisted successful lifecycle events in newest-first order. Existing ' +
    'history is not backfilled, routine login/logout is excluded, and cursors are opaque.',
  tags: ['admin'],
  request: {
    params: AdminUserDetailParamsSchema,
    query: AdminReaderActivityQuerySchema,
  },
  responses: {
    200: {
      content: { 'application/json': { schema: AdminReaderActivitySchema } },
      description: 'The Reader lifecycle activity page.',
    },
    400: {
      content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
      description: 'Invalid parameters or cursor.',
    },
    401: {
      content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
      description: 'No authoritative Administrator session.',
    },
    403: {
      content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
      description: 'The actor lacks authority or is disabled.',
    },
    404: {
      content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
      description: 'Reader not found.',
    },
    500: {
      content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
      description: 'Internal failure.',
    },
  },
});

const adminReaderSessionResponses = {
  400: {
    content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
    description: 'Invalid session selector, cursor, or page size.',
  },
  401: {
    content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
    description: 'No authoritative Administrator session.',
  },
  403: {
    content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
    description: 'The Administrator is forbidden or disabled.',
  },
  404: {
    content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
    description: 'Reader not found.',
  },
  500: {
    content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
    description: 'The request could not be completed or audited.',
  },
} as const;

export const adminReaderSessionsRoute = createRoute({
  method: 'get',
  path: '/admin/users/{userId}/sessions',
  operationId: 'listAdminReaderSessions',
  summary: 'List active Reader sessions',
  description:
    'Returns only active, nonexpired Reader sessions using opaque selectors and a newest-first cursor. ' +
    'Session tokens and connection/device metadata are never exposed.',
  tags: ['admin'],
  request: {
    params: AdminUserDetailParamsSchema,
    query: AdminReaderSessionsQuerySchema,
  },
  responses: {
    200: {
      content: { 'application/json': { schema: AdminReaderSessionsSchema } },
      description: 'The active Reader session page.',
    },
    ...adminReaderSessionResponses,
  },
});

export const adminReaderSessionRevokeRoute = createRoute({
  method: 'delete',
  path: '/admin/users/{userId}/sessions/{sessionId}',
  operationId: 'revokeAdminReaderSession',
  summary: 'Revoke one Reader session',
  description:
    'Revokes one session belonging to the target Reader. Missing and foreign selectors are indistinguishable no-ops. No If-Match or Idempotency-Key is required.',
  tags: ['admin'],
  request: { params: AdminReaderSessionParamsSchema },
  responses: {
    200: {
      content: { 'application/json': { schema: AdminReaderSessionRevocationSchema } },
      description: 'The current Reader access state and whether a session was revoked.',
    },
    ...adminReaderSessionResponses,
  },
});

export const adminReaderSessionsRevokeAllRoute = createRoute({
  method: 'delete',
  path: '/admin/users/{userId}/sessions',
  operationId: 'revokeAllAdminReaderSessions',
  summary: 'Revoke all Reader sessions',
  description:
    'Revokes all active Reader sessions without changing account access or preventing future login. No If-Match or Idempotency-Key is required.',
  tags: ['admin'],
  request: { params: AdminUserDetailParamsSchema },
  responses: {
    200: {
      content: { 'application/json': { schema: AdminReaderSessionRevocationSchema } },
      description: 'The current Reader access state and whether any sessions were revoked.',
    },
    ...adminReaderSessionResponses,
  },
});

export const adminReaderAccessRoute = createRoute({
  method: 'put',
  path: '/admin/users/{userId}/access',
  operationId: 'updateAdminReaderAccess',
  summary: 'Disable or rehabilitate Reader access',
  description:
    'Changes the Reader access state with its account revision precondition. Disabling revokes all ' +
    'Reader sessions; rehabilitation permits future sign-in but never restores revoked sessions. ' +
    'An active deletion request blocks this independent access transition.',
  tags: ['admin'],
  request: {
    params: AdminUserDetailParamsSchema,
    headers: adminReaderIfMatchHeaders,
    body: { content: { 'application/json': { schema: AdminReaderAccessRequestSchema } } },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: AdminReaderAccessResultSchema } },
      description: 'The current or changed Reader access state.',
    },
    ...adminReaderCommandResponses,
  },
});

export const adminReaderSocialIdentityUnlinkRoute = createRoute({
  method: 'delete',
  path: '/admin/users/{userId}/social-identities/{associationId}',
  operationId: 'unlinkAdminReaderSocialIdentity',
  summary: 'Unlink one local Reader social identity',
  description:
    'Removes one local association and its credentials, revokes Reader sessions, advances the account revision and records audit/lifecycle events atomically. No remote provider revocation is performed.',
  tags: ['admin'],
  request: {
    params: AdminReaderSocialIdentityParamsSchema,
    headers: adminReaderSocialIdentityHeaders,
  },
  responses: {
    200: {
      content: { 'application/json': { schema: AdminReaderSocialIdentityUnlinkSchema } },
      description: 'The association was removed or was already absent.',
    },
    ...adminReaderCommandResponses,
  },
});

export const adminReaderEmailVerificationRoute = createRoute({
  method: 'put',
  path: '/admin/users/{userId}/email-verification',
  operationId: 'forceAdminReaderEmailVerification',
  summary: 'Force the canonical Reader email verified',
  description:
    'Marks only the current canonical Reader email verified and invalidates pending ' +
    'verification actions. It never sends mail or revokes Reader sessions.',
  tags: ['admin'],
  request: {
    params: AdminUserDetailParamsSchema,
    headers: adminReaderIfMatchHeaders,
  },
  responses: {
    200: {
      content: { 'application/json': { schema: AdminReaderEmailVerificationSchema } },
      description: 'The current canonical email verification state.',
    },
    ...adminReaderCommandResponses,
  },
});

export const adminReaderVerificationMessageRoute = createRoute({
  method: 'post',
  path: '/admin/users/{userId}/email-verification/messages',
  operationId: 'requestAdminReaderEmailVerificationMessage',
  summary: 'Schedule a Reader verification message',
  description:
    'Schedules a new verification message for an unverified Reader email without ' +
    'exposing a token, action URL or delivery result.',
  tags: ['admin'],
  request: {
    params: AdminUserDetailParamsSchema,
    headers: adminReaderMessageHeaders,
    body: { content: { 'application/json': { schema: AdminReaderMessageRequestSchema } } },
  },
  responses: {
    202: {
      content: { 'application/json': { schema: AdminReaderMessageSchema } },
      description: 'The verification message was accepted for scheduling.',
    },
    ...adminReaderCommandResponses,
  },
});

export const adminReaderPasswordRecoveryMessageRoute = createRoute({
  method: 'post',
  path: '/admin/users/{userId}/password-recovery/messages',
  operationId: 'requestAdminReaderPasswordRecoveryMessage',
  summary: 'Schedule a Reader password recovery message',
  description:
    'Schedules normal password recovery only for a Reader with a usable credential ' +
    'method. The Administrator never receives or sets the password.',
  tags: ['admin'],
  request: {
    params: AdminUserDetailParamsSchema,
    headers: adminReaderMessageHeaders,
    body: { content: { 'application/json': { schema: AdminReaderMessageRequestSchema } } },
  },
  responses: {
    202: {
      content: { 'application/json': { schema: AdminReaderMessageSchema } },
      description: 'The recovery message was accepted for scheduling.',
    },
    ...adminReaderCommandResponses,
  },
});

export const adminReaderEmailChangeRoute = createRoute({
  method: 'post',
  path: '/admin/users/{userId}/email-changes',
  operationId: 'startAdminReaderEmailChange',
  summary: 'Create or replace a pending Reader email change',
  description:
    'Reserves a normalized email for an active Reader and schedules verification to the new ' +
    'address plus a notice to the current address. The canonical email remains unchanged until ' +
    'the public verification action completes.',
  tags: ['admin'],
  request: {
    params: AdminUserDetailParamsSchema,
    headers: adminReaderEmailChangeCreateHeaders,
    body: { content: { 'application/json': { schema: AdminReaderEmailChangeRequestSchema } } },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: AdminReaderEmailChangeSchema } },
      description: 'An existing pending email-change workflow was replaced.',
    },
    201: {
      content: { 'application/json': { schema: AdminReaderEmailChangeSchema } },
      description: 'A new email-change workflow was created.',
    },
    ...adminReaderEmailChangeResponses,
  },
});

export const adminReaderEmailChangeMessageRoute = createRoute({
  method: 'post',
  path: '/admin/users/{userId}/email-changes/{emailChangeId}/messages',
  operationId: 'resendAdminReaderEmailChangeMessage',
  summary: 'Resend a pending Reader email-change message',
  description:
    'Rotates the verification token and schedules the verification and current-address notice ' +
    'for a pending Reader email-change workflow.',
  tags: ['admin'],
  request: {
    params: AdminReaderEmailChangeParamsSchema,
    headers: adminReaderMessageHeaders,
    body: { content: { 'application/json': { schema: AdminReaderEmailChangeCommandSchema } } },
  },
  responses: {
    202: {
      content: { 'application/json': { schema: AdminReaderEmailChangeMessageSchema } },
      description: 'The email-change messages were accepted for scheduling.',
    },
    ...adminReaderEmailChangeResponses,
  },
});

export const adminReaderEmailChangeCancelRoute = createRoute({
  method: 'delete',
  path: '/admin/users/{userId}/email-changes/{emailChangeId}',
  operationId: 'cancelAdminReaderEmailChange',
  summary: 'Cancel a pending Reader email change',
  description:
    'Cancels a pending email-change workflow with its workflow revision precondition and releases ' +
    'the email reservation.',
  tags: ['admin'],
  request: {
    params: AdminReaderEmailChangeParamsSchema,
    headers: adminReaderEmailChangeWorkflowHeaders,
  },
  responses: {
    200: {
      content: { 'application/json': { schema: AdminReaderEmailChangeCancelSchema } },
      description: 'The current or newly cancelled workflow state.',
    },
    ...adminReaderEmailChangeResponses,
  },
});

const adminReaderDeletionRequestResponses = {
  400: {
    content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
    description: 'Invalid request or note.',
  },
  401: {
    content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
    description: 'No authoritative Administrator session.',
  },
  403: {
    content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
    description: 'The actor is not authorized or is disabled.',
  },
  404: {
    content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
    description: 'Reader or deletion request not found.',
  },
  409: {
    content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
    description: 'An active request exists or the requested state transition is invalid.',
  },
  412: {
    content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
    description: 'The supplied account or workflow revision is stale.',
  },
  428: {
    content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
    description: 'A required If-Match or Idempotency-Key header is missing.',
  },
  500: {
    content: { 'application/problem+json': { schema: IdentityProblemDetailsSchema } },
    description: 'The command could not be audited or completed.',
  },
} as const;

export const adminReaderDeletionRequestRoute = createRoute({
  method: 'post',
  path: '/admin/users/{userId}/deletion-requests',
  operationId: 'createAdminReaderDeletionRequest',
  summary: 'Create a Reader deletion request for review',
  description:
    'Snapshots the Reader access state, immediately suspends effective access, revokes Reader ' +
    'sessions and atomically records the request, Event Ledger lifecycle event, audit event and ' +
    'idempotency result. The optional note is stored only on the request, never in ledger ' +
    'metadata. No email is sent.',
  tags: ['admin'],
  request: {
    params: AdminUserDetailParamsSchema,
    headers: adminReaderDeletionCreateHeaders,
    body: { content: { 'application/json': { schema: AdminReaderDeletionRequestCreateSchema } } },
  },
  responses: {
    201: {
      content: { 'application/json': { schema: AdminReaderDeletionRequestSchema } },
      description: 'A pending review request was created and effective access suspended.',
    },
    ...adminReaderDeletionRequestResponses,
  },
});

export const adminReaderDeletionInboxRoute = createRoute({
  method: 'get',
  path: '/admin/deletion-requests',
  operationId: 'listAdminReaderDeletionRequests',
  summary: 'List Reader deletion requests for administration',
  description:
    'Lists current pending-review or approved Reader deletion requests, ordered oldest first. ' +
    'Returns a count of all pending-review requests and never includes private notes.',
  tags: ['admin'],
  request: { query: AdminReaderDeletionInboxQuerySchema },
  responses: {
    200: {
      content: { 'application/json': { schema: AdminReaderDeletionInboxSchema } },
      description: 'A page of current Reader deletion requests and the pending-review count.',
    },
    ...problemResponses('Authorization or lookup failure as RFC 9457 Problem Details.'),
  },
});

export const adminReaderDeletionRequestStatusRoute = createRoute({
  method: 'put',
  path: '/admin/users/{userId}/deletion-requests/{requestId}/status',
  operationId: 'transitionAdminReaderDeletionRequest',
  summary: 'Review or cancel a Reader deletion request',
  description:
    'Transitions pending_review to approved, rejected or cancelled, and permits approved to be ' +
    'cancelled while no material deletion exists. Rejecting or cancelling restores the exact ' +
    'snapshotted access state. Approval/rejection require an administrative note; notes are ' +
    'stored only on the request and never copied to the Event Ledger.',
  tags: ['admin'],
  request: {
    params: AdminReaderDeletionRequestParamsSchema,
    headers: adminReaderDeletionTransitionHeaders,
    body: { content: { 'application/json': { schema: AdminReaderDeletionRequestStatusSchema } } },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: AdminReaderDeletionRequestTransitionSchema } },
      description:
        'The deletion request transitioned or the current same-state result was replayed.',
    },
    ...adminReaderDeletionRequestResponses,
  },
});

export const adminReaderErasureRoute = createRoute({
  method: 'post',
  path: '/admin/users/{userId}/deletion-requests/{requestId}/erase',
  operationId: 'eraseAdminReader',
  summary: 'Approve and erase a Reader or erase an already-approved Reader',
  description:
    'Synchronously erases a suspended Reader with no Account Photo or pending cleanup. One confirmation handles pending approval or an already-approved request. The D1 transaction records only a detached minimum receipt; production and any uncertain object inventory are blocked.',
  tags: ['admin'],
  request: {
    params: AdminReaderDeletionRequestParamsSchema,
    headers: adminReaderErasureHeaders,
    body: { content: { 'application/json': { schema: AdminReaderErasureRequestSchema } } },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: AdminReaderErasureReceiptSchema } },
      description: 'The Reader was erased and detached completion evidence committed.',
    },
    ...adminReaderCommandResponses,
  },
});

export const adminUserAccountDetailsRoute = createRoute({
  method: 'get',
  path: '/admin/users/{userId}/account-details',
  operationId: 'getAdminUserAccountDetails',
  summary: 'Read one User’s Account Details for administrators',
  description:
    'Returns only the selected User’s optional Account Details to an authorized Administrator. ' +
    'Anonymous or invalid sessions receive 401; non-administrators receive 403 before target ' +
    'existence is disclosed; authorized missing Users receive 404.',
  tags: ['admin'],
  request: { params: AdminUserDetailParamsSchema },
  responses: {
    200: {
      content: { 'application/json': { schema: AccountDetailsSchema } },
      description: 'The selected User’s Account Details.',
    },
    ...problemResponses('Authorization or lookup failure as RFC 9457 Problem Details.'),
  },
});

export const updateAdminUserAccountDetailsRoute = createRoute({
  method: 'patch',
  path: '/admin/users/{userId}/account-details',
  operationId: 'updateAdminUserAccountDetails',
  summary: 'Update one User’s Account Details for administrators',
  description:
    'Atomically updates only allowlisted Account Details for the selected User. ' +
    'Unknown or Identity-owned fields reject the entire request.',
  tags: ['admin'],
  request: {
    params: AdminUserDetailParamsSchema,
    body: { content: { 'application/json': { schema: UpdateAccountDetailsSchema } } },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: AccountDetailsSchema } },
      description: 'The selected User’s updated Account Details.',
    },
    ...problemResponses('Validation, authorization or lookup failure as RFC 9457 Problem Details.'),
  },
});

export const adminLoginRoute = createRoute({
  method: 'post',
  path: '/admin/auth/login',
  operationId: 'loginAdministrator',
  summary: 'Establish an Administrator session',
  tags: ['admin'],
  request: { body: { content: { 'application/json': { schema: LoginRequestSchema } } } },
  responses: {
    200: {
      content: { 'application/json': { schema: LoginResultSchema } },
      description: 'Authenticated.',
    },
    ...problemResponses('Administrator authentication failure.'),
  },
});

export const adminSignOutRoute = createRoute({
  method: 'post',
  path: '/admin/auth/sign-out',
  operationId: 'signOutAdministrator',
  summary: 'Invalidate the current Administrator session',
  tags: ['admin'],
  responses: {
    200: {
      content: { 'application/json': { schema: SignOutResultSchema } },
      description: 'Signed out.',
    },
    ...problemResponses('Administrator sign-out failure.'),
  },
});

export const adminVerifyEmailRoute = createRoute({
  method: 'post',
  path: '/admin/auth/verify-email',
  operationId: 'verifyAdministratorEmail',
  summary: 'Complete Administrator email verification',
  tags: ['admin'],
  request: { body: { content: { 'application/json': { schema: VerifyEmailRequestSchema } } } },
  responses: {
    200: {
      content: { 'application/json': { schema: VerifyEmailResultSchema } },
      description: 'Verified.',
    },
    ...problemResponses('Verification failure.'),
  },
});

export const adminRequestVerificationRoute = createRoute({
  method: 'post',
  path: '/admin/auth/request-verification',
  operationId: 'requestAdministratorVerification',
  summary: 'Request Administrator email verification',
  tags: ['admin'],
  request: {
    body: { content: { 'application/json': { schema: RequestVerificationRequestSchema } } },
  },
  responses: {
    202: {
      content: { 'application/json': { schema: RequestVerificationResultSchema } },
      description: 'Accepted.',
    },
    ...problemResponses('Verification request failure.'),
  },
});

export const adminRequestPasswordResetRoute = createRoute({
  method: 'post',
  path: '/admin/auth/request-password-reset',
  operationId: 'requestAdministratorPasswordReset',
  summary: 'Request Administrator password recovery',
  tags: ['admin'],
  request: {
    body: { content: { 'application/json': { schema: RequestPasswordResetRequestSchema } } },
  },
  responses: {
    202: {
      content: { 'application/json': { schema: RequestPasswordResetResultSchema } },
      description: 'Accepted.',
    },
    ...problemResponses('Password reset request failure.'),
  },
});

export const adminCheckPasswordResetRoute = createRoute({
  method: 'post',
  path: '/admin/auth/check-password-reset',
  operationId: 'checkAdministratorPasswordReset',
  summary: 'Check an Administrator password-reset action',
  tags: ['admin'],
  request: {
    body: { content: { 'application/json': { schema: CheckPasswordResetRequestSchema } } },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: CheckPasswordResetResultSchema } },
      description: 'Token status.',
    },
    ...problemResponses('Password reset check failure.'),
  },
});

export const adminResetPasswordRoute = createRoute({
  method: 'post',
  path: '/admin/auth/reset-password',
  operationId: 'resetAdministratorPassword',
  summary: 'Complete Administrator password reset',
  tags: ['admin'],
  request: { body: { content: { 'application/json': { schema: ResetPasswordRequestSchema } } } },
  responses: {
    200: {
      content: { 'application/json': { schema: ResetPasswordResultSchema } },
      description: 'Password reset.',
    },
    ...problemResponses('Password reset failure.'),
  },
});
