import { returnPath } from "@/lib/return-path";
import { signInWithGitHub } from "./actions";
import { PasskeySignIn } from "./passkey-sign-in";

export default async function SignIn({ searchParams }: { searchParams: Promise<{ next?: string | string[] }> }) {
  const next = returnPath((await searchParams).next);
  return (
    <main>
      <h1>Marshal Factory</h1>
      <form action={signInWithGitHub}>
        {next && <input type="hidden" name="next" value={next} />}
        <button type="submit">Sign in with GitHub</button>
      </form>
      <PasskeySignIn next={next} />
    </main>
  );
}
