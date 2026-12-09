import { z } from '@hono/zod-openapi';
import type { D1Database } from '@cloudflare/workers-types';
import {
  PASSWORD_POLICY_RULE_NAMES,
  evaluatePasswordRules,
  type PasswordPolicyEvaluation as PasswordPolicyRulesEvaluation,
  type PasswordPolicyRule,
} from './password-policy-rules.js';

export { PASSWORD_POLICY_RULE_NAMES };
export { evaluatePasswordRules };
export type { PasswordPolicyRule };

export interface EffectivePasswordPolicy {
  readonly policy: PasswordPolicy;
  readonly source: 'deployment' | 'database';
  readonly revision: number;
}

export const PasswordPolicyRuleSchema = z.enum(PASSWORD_POLICY_RULE_NAMES);

const PasswordPolicyFieldsSchema = z.object({
  minLength: z.number().int(),
  maxLength: z.number().int(),
  minUppercase: z.number().int(),
  minLowercase: z.number().int(),
  minDigits: z.number().int(),
  minSymbols: z.number().int(),
});

// This unbounded extension shape intentionally preserves the existing
// Problem Details wire/OpenAPI representation. The public AuthConfig policy
// applies deployment bounds and examples to the same canonical fields below.
export const PasswordPolicyProblemSchema = PasswordPolicyFieldsSchema;

export const PasswordPolicySchema = PasswordPolicyFieldsSchema.extend({
  minLength: z.number().int().min(1).max(128).openapi({ example: 8 }),
  maxLength: z.number().int().min(1).max(128).openapi({ example: 128 }),
  minUppercase: z.number().int().min(0).max(128).openapi({ example: 1 }),
  minLowercase: z.number().int().min(0).max(128).openapi({ example: 1 }),
  minDigits: z.number().int().min(0).max(128).openapi({ example: 1 }),
  minSymbols: z.number().int().min(0).max(128).openapi({ example: 0 }),
}).openapi('PasswordPolicy');

export type PasswordPolicy = z.infer<typeof PasswordPolicySchema>;

export interface PasswordPolicyViolation {
  readonly failedRules: readonly PasswordPolicyRule[];
  readonly passwordPolicy: PasswordPolicy;
}

export interface PasswordPolicyResult extends PasswordPolicyRulesEvaluation {
  readonly policy: PasswordPolicy;
}

export function evaluatePasswordPolicy(
  password: string,
  policy: PasswordPolicy,
): PasswordPolicyResult {
  return { ...evaluatePasswordRules(password, policy), policy };
}

// Read on every operation: a committed override applies to the very next
// password-creation request, while existing deployments inherit config.
export async function readEffectivePasswordPolicy(
  db: D1Database,
  deploymentPolicy: PasswordPolicy,
): Promise<EffectivePasswordPolicy> {
  const row = await db
    .prepare(
      `SELECT policy_json, revision
       FROM reader_password_policy_state
       WHERE id = 1`,
    )
    .first<{
      policy_json: string | null;
      revision: number;
    }>();
  if (row === null) throw new Error('Password policy state could not be read.');
  const revision = row.revision;
  if (row.policy_json === null) {
    return {
      policy: deploymentPolicy,
      source: 'deployment',
      revision,
    };
  }
  const policy: unknown = JSON.parse(row.policy_json);
  return {
    policy: PasswordPolicySchema.parse(policy),
    source: 'database',
    revision,
  };
}
