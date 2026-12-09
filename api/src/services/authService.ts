import argon2 from "argon2";
import postgres, { type ISql } from "postgres";
import { z } from "zod";
import { AppError } from "../lib/errors.js";
import { signAccessToken } from "../lib/jwt.js";
import type { UserRole } from "../lib/authTypes.js";

export const registerSchema = z.object({
  email: z.string().trim().toLowerCase().pipe(z.email()),
  password: z.string().min(8).max(128)
});

export const loginSchema = z.object({
  email: z.string().trim().toLowerCase().pipe(z.email()),
  password: z.string().min(1).max(128)
});

export type RegisterInput = z.infer<typeof registerSchema>;
export type LoginInput = z.infer<typeof loginSchema>;

export interface PublicUser {
  id: string;
  email: string;
  role: UserRole;
  createdAt: string;
}

export interface AuthResult {
  user: PublicUser;
  token: string;
}

interface UserRow {
  id: string;
  email: string;
  role: UserRole;
  created_at: Date;
}

interface UserAuthRow extends UserRow {
  password_hash: string;
}

const DUMMY_ARGON2_HASH =
  "$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHR2YWx1ZQ$RdescudvJCsgt3ub+b+dWRWJTmaaJObG";

function toPublicUser(row: UserRow): PublicUser {
  return {
    id: row.id,
    email: row.email,
    role: row.role,
    createdAt: row.created_at.toISOString()
  };
}

async function verifyPasswordSafe(hash: string, password: string): Promise<boolean> {
  try {
    return await argon2.verify(hash, password);
  } catch {
    return false;
  }
}

export async function registerUser(db: ISql, input: RegisterInput): Promise<AuthResult> {
  const passwordHash = await argon2.hash(input.password, {
    type: argon2.argon2id
  });

  try {
    const [created] = await db<UserRow[]>`
      INSERT INTO users (email, password_hash)
      VALUES (${input.email}, ${passwordHash})
      RETURNING id, email, role, created_at
    `;
    if (!created) {
      throw new AppError(500, "INTERNAL_ERROR", "Failed to create user");
    }
    const token = signAccessToken({ userId: created.id, role: created.role });
    return {
      user: toPublicUser(created),
      token
    };
  } catch (error: unknown) {
    if (error instanceof postgres.PostgresError && error.code === "23505") {
      throw new AppError(409, "EMAIL_ALREADY_EXISTS", "Email is already registered");
    }
    throw error;
  }
}

export async function loginUser(db: ISql, input: LoginInput): Promise<AuthResult> {
  const [user] = await db<UserAuthRow[]>`
    SELECT id, email, password_hash, role, created_at
    FROM users
    WHERE email = ${input.email}
  `;

  if (!user) {
    await verifyPasswordSafe(DUMMY_ARGON2_HASH, input.password);
    throw new AppError(401, "INVALID_CREDENTIALS", "Invalid email or password");
  }

  const passwordValid = await verifyPasswordSafe(user.password_hash, input.password);
  if (!passwordValid) {
    throw new AppError(401, "INVALID_CREDENTIALS", "Invalid email or password");
  }

  const token = signAccessToken({ userId: user.id, role: user.role });
  return {
    user: toPublicUser(user),
    token
  };
}
