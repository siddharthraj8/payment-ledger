import type { NextFunction, Request, Response } from "express";

export function requestLoggerMiddleware(req: Request, res: Response, next: NextFunction): void {
  const startedAt = process.hrtime.bigint();

  res.on("finish", () => {
    const durationMs = Number((process.hrtime.bigint() - startedAt) / 1_000_000n);
    const cleanPath = req.originalUrl.split("?")[0] ?? req.path;
    console.log(
      JSON.stringify({
        level: "info",
        requestId: req.requestId ?? null,
        method: req.method,
        path: cleanPath,
        statusCode: res.statusCode,
        durationMs,
        userId: req.auth?.userId ?? null
      })
    );
  });

  next();
}
