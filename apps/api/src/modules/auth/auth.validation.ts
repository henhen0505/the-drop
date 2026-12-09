import { z } from 'zod';

// Shared by register, login, forgot-password and the Google email claim (service layer). Every stored
// email is plain ASCII, trimmed and lower-case (users_email_normalized). The ASCII check runs first:
// trim() and toLowerCase() would otherwise fold U+212A (Kelvin) and Unicode spaces into a different,
// valid-looking address.
export const emailSchema = z
  .string()
  .regex(/^[^\u0080-\uFFFF]*$/, 'Email must use plain ASCII characters')
  .trim()
  .toLowerCase()
  .email()
  .max(254);

export const registerSchema = {
  body: z.object({
    email: emailSchema,
    password: z
      .string()
      .min(8, 'Password must be at least 8 characters')
      .max(72, 'Password must be at most 72 characters'),
    displayName: z.string().min(1).max(100),
  }),
};

export const loginSchema = {
  body: z.object({
    email: emailSchema,
    password: z.string().min(1),
  }),
};

export const googleSchema = {
  body: z.object({
    idToken: z.string().min(1),
  }),
};

export const forgotPasswordSchema = {
  body: z.object({
    email: emailSchema,
  }),
};

// The code is checked for its shape by the service (normalizeSignInCode), so a bad one never reaches
// the database. The cap only bounds what a client can make the server parse.
export const redeemSignInCodeSchema = {
  body: z.object({
    email: emailSchema,
    code: z.string().min(1).max(32),
  }),
};

export const resetPasswordSchema = {
  body: z.object({
    token: z.string().min(1),
    newPassword: z
      .string()
      .min(8, 'Password must be at least 8 characters')
      .max(72, 'Password must be at most 72 characters'),
  }),
};
