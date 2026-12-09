import type { PasswordPolicy } from './password-policy.js';

export const ADMINISTRATOR_PASSWORD_POLICY: PasswordPolicy = {
  minLength: 15,
  maxLength: 128,
  minUppercase: 1,
  minLowercase: 0,
  minDigits: 1,
  minSymbols: 1,
};
