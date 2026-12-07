import { OWNER_LOGIN_SETTING } from "@factory/core";
import { listMembers, resolveActors } from "@factory/db";
import { InviteForm, SeatActions } from "@/components/members/member-forms";
import { Badge } from "@/components/ui/badge";
import { authConfig } from "../../../auth";
import { requireCan } from "../../../principal";
import { db } from "../../../services";

export const dynamic = "force-dynamic";

const DateOnly = ({ at }: { at: Date }) => <time dateTime={at.toISOString()}>{at.toISOString().slice(0, 10)}</time>;

const STATE = {
  invited: { label: "Invited", variant: "outline" },
  active: { label: "Member", variant: "default" },
  removed: { label: "Removed", variant: "secondary" },
} as const;

export default async function MembersPage() {
  await requireCan("manage_members");
  const rows = await listMembers(db().db);
  const inviters = await resolveActors(db().db, [...new Set(rows.map((row) => row.invitedBy))]);
  const owner = authConfig(process.env).ownerLogin?.trim();
  const now = new Date();
  return (
    <main className="mx-auto flex max-w-3xl flex-col gap-6 px-4 py-8">
      <header className="flex flex-col gap-1">
        <h1 className="text-xl font-semibold tracking-tight">Members</h1>
        <p className="text-sm text-muted-foreground">
          Invite a teammate by GitHub login. They sign in with GitHub through the link, once, within seven days. Members file, answer, steer, take over and merge; only the owner changes settings and members.
        </p>
      </header>
      <InviteForm />
      <table aria-label="Members" className="w-full text-sm">
        <thead className="text-left text-xs text-muted-foreground">
          <tr className="border-b">
            <th className="py-2 pr-3 font-medium">GitHub login</th>
            <th className="py-2 pr-3 font-medium">State</th>
            <th className="hidden py-2 pr-3 font-medium sm:table-cell">Invited</th>
            <th className="hidden py-2 pr-3 font-medium sm:table-cell">Joined</th>
            <th className="py-2 font-medium">
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody className="divide-y">
          {owner ? (
            <tr data-login={owner.toLowerCase()} data-state="owner">
              <td className="py-2.5 pr-3 font-medium">{owner}</td>
              <td className="py-2.5 pr-3">
                <Badge>Owner</Badge>
              </td>
              <td className="hidden py-2.5 pr-3 text-muted-foreground sm:table-cell">Set by {OWNER_LOGIN_SETTING}</td>
              <td className="hidden sm:table-cell" />
              <td />
            </tr>
          ) : null}
          {rows.map((row) => {
            const expired = row.state === "invited" && row.expiresAt !== null && row.expiresAt <= now;
            return (
              <tr key={row.login} data-login={row.login} data-state={row.state}>
                <td className="py-2.5 pr-3 font-medium">{row.githubLogin ?? row.login}</td>
                <td className="py-2.5 pr-3">
                  <Badge variant={STATE[row.state].variant}>{expired ? "Invite expired" : STATE[row.state].label}</Badge>
                </td>
                <td className="hidden py-2.5 pr-3 text-muted-foreground sm:table-cell">
                  <DateOnly at={row.invitedAt} /> by {inviters[row.invitedBy] ?? row.invitedBy}
                </td>
                <td className="hidden py-2.5 pr-3 text-muted-foreground sm:table-cell">{row.joinedAt ? <DateOnly at={row.joinedAt} /> : null}</td>
                <td className="py-2.5 text-right">
                  <SeatActions login={row.login} state={row.state} />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {rows.length === 0 ? <p className="text-sm text-muted-foreground">No one is invited yet.</p> : null}
    </main>
  );
}
