import { signInWithGitHub } from "./actions";
import { PasskeySignIn } from "./passkey-sign-in";

export default function SignIn() {
  return (
    <main>
      <h1>Marshal Factory</h1>
      <form action={signInWithGitHub}>
        <button type="submit">Sign in with GitHub</button>
      </form>
      <PasskeySignIn />
    </main>
  );
}
