"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { authClient } from "@/lib/auth-client";
import { errorCodeOf } from "@/lib/auth-error";

const KNOWN_FAILURES = new Map([
  ["AUTH_CANCELLED", "Passkey sign-in was cancelled."],
  ["PASSKEY_NOT_FOUND", "This factory does not know that passkey. Sign in with GitHub, then add it on your account page."],
]);

const knownFailure = (code: string | null): string | undefined => (code === null ? undefined : KNOWN_FAILURES.get(code));

export function PasskeySignIn({ next }: { next: string | null }) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function signIn() {
    setPending(true);
    setError(null);
    const { error } = await authClient.signIn.passkey();
    if (!error) return router.replace(next ?? "/");
    setPending(false);
    const code = errorCodeOf(error);
    // A 403 is the session gate's refusal, whose code is a sign-in refusal reason the error page explains.
    if (error.status === 403 && code) return router.push(`/sign-in/error?error=${encodeURIComponent(code)}`);
    setError(knownFailure(code) ?? `Passkey sign-in failed: ${error.message ?? error.statusText}`);
  }

  return (
    <div>
      <button type="button" onClick={signIn} disabled={pending}>
        Sign in with a passkey
      </button>
      {error ? <p role="alert">{error}</p> : null}
    </div>
  );
}
