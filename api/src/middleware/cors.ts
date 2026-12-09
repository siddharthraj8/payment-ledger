import type { NextFunction, Request, Response } from "express";

export function createCorsMiddleware(allowedOriginsRaw: string) {
  const allowedOrigins = new Set(
    allowedOriginsRaw
      .split(",")
      .map((origin) => origin.trim())
      .filter((origin) => origin.length > 0)
  );

  return (req: Request, res: Response, next: NextFunction): void => {
    const requestOrigin = req.header("origin");
    if (requestOrigin && (allowedOrigins.has("*") || allowedOrigins.has(requestOrigin))) {
      res.setHeader("Access-Control-Allow-Origin", requestOrigin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Content-Type,Authorization,Idempotency-Key,X-Request-Id"
      );
      res.setHeader("Access-Control-Expose-Headers", "X-Request-Id,Retry-After");
    }

    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }

    next();
  };
}
