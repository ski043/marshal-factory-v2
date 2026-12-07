import { type Actor, githubActor } from "@factory/core";
import { principalOfGitHubUser, type Queryable } from "@factory/db";
import type { PrReader, RepoRole } from "@factory/github";
import { FACTORY_LABEL } from "./github-issues";
import type { SourceLink } from "./link";

export type IssueClient = Pick<PrReader, "issue" | "repoRole" | "upsertIssueComment">;

/** A filed job pushes code to the repo and may merge, so triage, which can label, is not enough to file or answer. */
const WRITERS: ReadonlySet<RepoRole> = new Set(["write", "maintain", "admin"]);

const markerOf = (marker: string) => `<!-- factory:${marker} -->`;

export function githubLink(client: IssueClient, db: Queryable): SourceLink<"github"> {
  return {
    source: "github",
    async verify(user, ref, act) {
      const principal = await principalOfGitHubUser(db, user.id);
      const actor: Actor = principal ? { actor: principal.actor, role: principal.role } : { actor: githubActor(user.id, user.login), role: "member" };
      // GitHub already asked for triage to remove a label, and for triage or authorship to close.
      if (act === "stop") return actor;
      return WRITERS.has(await client.repoRole(ref.repo, user.login)) ? actor : null;
    },
    async current(ref) {
      const issue = await client.issue(ref.repo, ref.number);
      return { open: issue.open, filed: issue.labels.includes(FACTORY_LABEL), title: issue.title, body: issue.body };
    },
    post: (ref, marker, body, since) => client.upsertIssueComment(ref.repo, ref.number, markerOf(marker), `${body}\n\n${markerOf(marker)}`, since),
  };
}
