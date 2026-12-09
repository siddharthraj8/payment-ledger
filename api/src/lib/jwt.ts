import jwt from "jsonwebtoken";
import { z } from "zod";
import { env } from "../config/env.js";
import { AppError } from "./errors.js";
import type { AuthContext } from "./authTypes.js";

const tokenPayloadSchema = z.object({
  sub: z.uuid(),
  role: z.enum(["user", "admin"])
});

export function signAccessToken(
  context: AuthContext,
  expiresIn: jwt.SignOptions["expiresIn"] = env.JWT_EXPIRES_IN as jwt.SignOptions["expiresIn"]
): string {
  return jwt.sign({ role: context.role }, env.JWT_SECRET, {
    subject: context.userId,
    expiresIn
  });
}

export function verifyAccessToken(token: string): AuthContext {
  try {
    const decoded = jwt.verify(token, env.JWT_SECRET);
    const parsed = tokenPayloadSchema.safeParse(decoded);
    if (!parsed.success) {
      throw new AppError(401, "UNAUTHORIZED", "Invalid or expired token");
    }
    return {
      userId: parsed.data.sub,
      role: parsed.data.role
    };
  } catch (error: unknown) {
    if (error instanceof AppError) {
      throw error;
    }
    throw new AppError(401, "UNAUTHORIZED", "Invalid or expired token");
  }
}
