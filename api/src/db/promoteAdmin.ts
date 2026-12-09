import path from "node:path";
import { pathToFileURL } from "node:url";
import type { ISql } from "postgres";
import { z } from "zod";

const emailSchema = z.string().trim().toLowerCase().pipe(z.email());

export interface PromotedAdmin {
  id: string;
  email: string;
  role: "admin";
}

export async function promoteUserToAdmin(db: ISql, rawEmail: string): Promise<PromotedAdmin> {
  const email = emailSchema.parse(rawEmail);
  const [updated] = await db<PromotedAdmin[]>`
    UPDATE users
    SET role = 'admin'
    WHERE email = ${email}
    RETURNING id, email, role
  `;
  if (!updated) {
    throw new Error(`User not found for email: ${email}`);
  }
  return updated;
}

const entryArg = process.argv[1];
const isDirectExecution =
  entryArg !== undefined && pathToFileURL(path.resolve(entryArg)).href === import.meta.url;

if (isDirectExecution) {
  const targetEmail = process.argv[2];
  if (!targetEmail) {
    console.error("Usage: npm run promote-admin -- <email>");
    process.exit(1);
  }
  const { sql } = await import("./client.js");
  try {
    const promoted = await promoteUserToAdmin(sql, targetEmail);
    console.log(`Promoted ${promoted.email} (${promoted.id}) to ${promoted.role}`);
  } catch (error: unknown) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    await sql.end();
  }
}
