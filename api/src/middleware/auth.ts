import type { NextFunction, Request, Response } from "express";
import type { AuthContext } from "../lib/authTypes.js";
import { AppError } from "../lib/errors.js";
import { verifyAccessToken } from "../lib/jwt.js";

export function requireAuth(req: Request, _res: Response, next: NextFunction): void {
  const header = req.header("authorization");
  if (!header) {
    throw new AppError(401, "UNAUTHORIZED", "Missing authorization header");
  }
  const parts = header.trim().split(/\s+/);
  if (parts.length !== 2 || !/^Bearer$/i.test(parts[0] ?? "") || !parts[1]) {
    throw new AppError(401, "UNAUTHORIZED", "Invalid authorization header");
  }
  req.auth = verifyAccessToken(parts[1]);
  next();
}

export function getAuthContext(req: Request): AuthContext {
  if (!req.auth) {
    throw new AppError(401, "UNAUTHORIZED", "Authentication required");
  }
  return req.auth;
}

export function requireAdmin(req: Request, _res: Response, next: NextFunction): void {
  const auth = getAuthContext(req);
  if (auth.role !== "admin") {
    throw new AppError(403, "FORBIDDEN", "Admin access required");
  }
  next();
}
