import { can, type Role } from "@factory/core";
import { ActivityIcon, FolderGitIcon, HeartPulseIcon, KeyRoundIcon, ListChecksIcon, ListIcon, LogOutIcon, PlugIcon, ReceiptIcon, SlidersHorizontalIcon, UserIcon, UsersIcon } from "lucide-react";
import Link from "next/link";
import { signOut } from "@/app/actions";
import { InboxLink } from "@/components/inbox/inbox-link";
import { ThemeToggle } from "@/components/theme-toggle";
import { Button, buttonVariants } from "@/components/ui/button";

const navLink = buttonVariants({ variant: "ghost", size: "sm" });
const label = "sr-only sm:not-sr-only";

export function SiteHeader({ login, role }: { login: string; role: Role }) {
  return (
    <header className="border-b">
      <div className="flex h-12 items-center justify-between gap-2 px-4 sm:gap-4">
        <Link href="/" className="flex shrink-0 items-center gap-2 text-sm font-semibold tracking-tight whitespace-nowrap">
          <span aria-hidden className="size-2 rounded-full bg-foreground" />
          <span className={label}>Marshal Factory</span>
        </Link>
        <div className="flex min-w-0 items-center gap-0.5 sm:gap-1">
          <Link href="/account" aria-label="Account" className={navLink}>
            <UserIcon aria-hidden className="sm:hidden" />
            <span className={label}>{login}</span>
          </Link>
          <InboxLink />
          <Link href="/activity" aria-label="Activity" className={navLink}>
            <ActivityIcon aria-hidden className="sm:hidden" />
            <span className={label}>Activity</span>
          </Link>
          <Link href="/jobs" aria-label="Jobs" className={navLink}>
            <ListIcon aria-hidden className="sm:hidden" />
            <span className={label}>Jobs</span>
          </Link>
          <Link href="/spend" aria-label="Spend" className={navLink}>
            <ReceiptIcon aria-hidden className="sm:hidden" />
            <span className={label}>Spend</span>
          </Link>
          <Link href="/health" aria-label="Health" className={navLink}>
            <HeartPulseIcon aria-hidden className="sm:hidden" />
            <span className={label}>Health</span>
          </Link>
          {can(role, "change_settings") && (
            <>
              <Link href="/repos" aria-label="Repositories" className={navLink}>
                <FolderGitIcon aria-hidden className="sm:hidden" />
                <span className={label}>Repositories</span>
              </Link>
              <Link href="/settings" aria-label="Settings" className={navLink}>
                <SlidersHorizontalIcon aria-hidden className="sm:hidden" />
                <span className={label}>Settings</span>
              </Link>
              <Link href="/setup" aria-label="Setup" className={navLink}>
                <ListChecksIcon aria-hidden className="sm:hidden" />
                <span className={label}>Setup</span>
              </Link>
              <Link href="/connect" aria-label="Connect" className={navLink}>
                <KeyRoundIcon aria-hidden className="sm:hidden" />
                <span className={label}>Connect</span>
              </Link>
              <Link href="/setup/github-app" aria-label="GitHub App" className={navLink}>
                <PlugIcon aria-hidden className="sm:hidden" />
                <span className={label}>GitHub App</span>
              </Link>
            </>
          )}
          {can(role, "manage_members") && (
            <Link href="/members" aria-label="Members" className={navLink}>
              <UsersIcon aria-hidden className="sm:hidden" />
              <span className={label}>Members</span>
            </Link>
          )}
          <ThemeToggle />
          <form action={signOut}>
            <Button type="submit" variant="ghost" size="sm" aria-label="Sign out">
              <LogOutIcon aria-hidden className="sm:hidden" />
              <span className={label}>Sign out</span>
            </Button>
          </form>
        </div>
      </div>
    </header>
  );
}
