export type UserRole = "user" | "admin";

export interface AuthContext {
  userId: string;
  role: UserRole;
}
