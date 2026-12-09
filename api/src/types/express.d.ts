import type { AuthContext } from "../lib/authTypes.js";

declare module "express-serve-static-core" {
  interface Request {
    requestId?: string;
    auth?: AuthContext;
  }
}
