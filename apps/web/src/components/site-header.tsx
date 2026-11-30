import Link from "next/link";
import { signOut } from "@/app/actions";
import { InboxLink } from "@/components/inbox/inbox-link";
import { ThemeToggle } from "@/components/theme-toggle";
import { Button, buttonVariants } from "@/components/ui/button";

export function SiteHeader({ login }: { login: string }) {
  return (
    <header className="border-b">
      <div className="flex h-12 items-center justify-between gap-4 px-4">
        <Link href="/" className="flex items-center gap-2 text-sm font-semibold tracking-tight">
          <span aria-hidden className="size-2 rounded-full bg-foreground" />
          Marshal Factory
        </Link>
        <div className="flex items-center gap-1">
          <span className="mr-2 hidden text-xs text-muted-foreground sm:inline">{login}</span>
          <InboxLink />
          <Link href="/activity" className={buttonVariants({ variant: "ghost", size: "sm" })}>
            Activity
          </Link>
          <Link href="/setup/github-app" className={buttonVariants({ variant: "ghost", size: "sm" })}>
            GitHub App
          </Link>
          <ThemeToggle />
          <form action={signOut}>
            <Button type="submit" variant="ghost" size="sm">
              Sign out
            </Button>
          </form>
        </div>
      </div>
    </header>
  );
}
