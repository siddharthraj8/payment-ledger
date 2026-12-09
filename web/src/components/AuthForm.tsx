import { useState, type SubmitEvent } from "react";
import { ApiError, apiClient, type AuthResponse } from "../api/client.ts";

interface AuthFormProps {
  onAuthenticated: (auth: AuthResponse) => void;
}

export function AuthForm({ onAuthenticated }: AuthFormProps) {
  const [mode, setMode] = useState<"login" | "register">("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  async function handleSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isSubmitting) {
      return;
    }
    setErrorMessage(null);
    setIsSubmitting(true);

    try {
      const response =
        mode === "login"
          ? await apiClient.login(email, password)
          : await apiClient.register(email, password);
      onAuthenticated(response);
    } catch (error: unknown) {
      if (error instanceof ApiError) {
        setErrorMessage(error.message);
      } else {
        setErrorMessage("Network error. Please check your connection and try again.");
      }
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <div className="auth-container">
      <div className="card auth-card">
        <h1>Payment Ledger</h1>
        <p className="subtitle">Double-entry wallet &amp; transfer console</p>

        <div className="tabs" role="tablist">
          <button
            type="button"
            className={mode === "login" ? "tab active" : "tab"}
            onClick={() => {
              setMode("login");
              setErrorMessage(null);
            }}
          >
            Login
          </button>
          <button
            type="button"
            className={mode === "register" ? "tab active" : "tab"}
            onClick={() => {
              setMode("register");
              setErrorMessage(null);
            }}
          >
            Register
          </button>
        </div>

        <form onSubmit={(event) => void handleSubmit(event)} className="stack">
          <label className="field">
            <span>Email</span>
            <input
              type="email"
              required
              autoComplete="email"
              value={email}
              onChange={(event) => {
                setEmail(event.target.value);
              }}
              placeholder="alice@example.com"
            />
          </label>

          <label className="field">
            <span>Password</span>
            <input
              type="password"
              required
              minLength={mode === "register" ? 8 : 1}
              autoComplete={mode === "login" ? "current-password" : "new-password"}
              value={password}
              onChange={(event) => {
                setPassword(event.target.value);
              }}
              placeholder={mode === "register" ? "Minimum 8 characters" : "Enter password"}
            />
          </label>

          {errorMessage && (
            <div className="alert error" role="alert">
              {errorMessage}
            </div>
          )}

          <button type="submit" className="btn primary" disabled={isSubmitting}>
            {isSubmitting
              ? mode === "login"
                ? "Signing in..."
                : "Creating account..."
              : mode === "login"
                ? "Sign In"
                : "Create Account"}
          </button>
        </form>
      </div>
    </div>
  );
}
