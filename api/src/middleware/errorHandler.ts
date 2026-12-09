import { randomUUID } from "node:crypto";
import type { ErrorRequestHandler, NextFunction, Request, Response } from "express";
import { ZodError } from "zod";
import { env, type Env } from "../config/env.js";
import { AppError } from "../lib/errors.js";

function isJsonSyntaxError(error: unknown): boolean {
  return (
    error instanceof SyntaxError &&
    "status" in error &&
    (error as { status?: unknown }).status === 400
  );
}

export function notFoundHandler(req: Request, _res: Response, next: NextFunction): void {
  next(new AppError(404, "NOT_FOUND", `Route ${req.method} ${req.path} not found`));
}

export function createErrorHandler(nodeEnv: Env["NODE_ENV"] = env.NODE_ENV): ErrorRequestHandler {
  return (error: unknown, req: Request, res: Response, _next: NextFunction): void => {
    const requestId = req.requestId ?? randomUUID();

    if (error instanceof AppError) {
      res.status(error.statusCode).json({
        error: {
          code: error.code,
          message: error.message,
          requestId
        }
      });
      return;
    }

    if (error instanceof ZodError) {
      const message = error.issues
        .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
        .join("; ");
      res.status(400).json({
        error: {
          code: "VALIDATION_ERROR",
          message,
          requestId
        }
      });
      return;
    }

    if (isJsonSyntaxError(error)) {
      res.status(400).json({
        error: {
          code: "INVALID_JSON",
          message: "Malformed JSON request body",
          requestId
        }
      });
      return;
    }

    console.error(
      JSON.stringify({
        level: "error",
        requestId,
        name: error instanceof Error ? error.name : "UnknownError"
      })
    );

    const message =
      nodeEnv === "production"
        ? "Internal server error"
        : error instanceof Error
          ? error.message
          : "Internal server error";

    res.status(500).json({
      error: {
        code: "INTERNAL_ERROR",
        message,
        requestId
      }
    });
  };
}

export const errorHandler = createErrorHandler();
