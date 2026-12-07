import { can, type ExternalSource, externalIdOf, type JobId, type SourceRef } from "@factory/core";
import { isEnabledRepo } from "@factory/db";
import { type SourceEvent, taskOf } from "./events";
import { intake, type IntakeDeps } from "./intake";
import type { SourceLink } from "./link";

export interface IngestDeps extends IntakeDeps {
  links: { readonly [S in ExternalSource]: SourceLink<S> | null };
}

export type IngestRefusal = "repo_unavailable" | "not_permitted";

export type IngestOutcome =
  | { kind: "claimed"; job: JobId }
  | { kind: "refused"; ref: SourceRef; reason: IngestRefusal }
  /** withdrawn: the thread is closed or unfiled by the time it is read. */
  | { kind: "dropped"; why: "withdrawn" | "not_connected" | "ignored" };

const REFUSALS: Readonly<Record<IngestRefusal, (ref: SourceRef) => string>> = {
  repo_unavailable: (ref) => `The factory does not work on ${ref.repo}. Ask the factory's owner to add and enable the repository, then add the label again.`,
  not_permitted: (ref) => `Only people with write access to ${ref.repo} can file an issue with the factory.`,
};

/** Applies one source event. Safe to run twice: the claim and each refusal comment dedupe. */
export async function ingest(deps: IngestDeps, event: SourceEvent): Promise<IngestOutcome> {
  if (event.kind !== "file") return { kind: "dropped", why: "ignored" };
  const { ref } = event;
  const link = deps.links[ref.source];
  if (!link) return { kind: "dropped", why: "not_connected" };
  const refuse = async (reason: IngestRefusal): Promise<IngestOutcome> => {
    await link.post(ref, `refused:${reason}:${externalIdOf(ref)}`, REFUSALS[reason](ref));
    return { kind: "refused", ref, reason };
  };

  const thread = await link.current(ref);
  if (!thread.open || !thread.filed) return { kind: "dropped", why: "withdrawn" };
  if (!(await isEnabledRepo(deps.db, event.repo))) return refuse("repo_unavailable");
  const actor = await link.verify(event.by, ref, "file");
  if (!actor || !can(actor.role, "file")) return refuse("not_permitted");
  const result = await intake(deps, { source: ref.source, externalId: externalIdOf(ref), task: taskOf(thread.title, thread.body), repo: event.repo, by: actor.actor });
  return result.kind === "claimed" ? { kind: "claimed", job: result.claimed.job } : refuse(result.reason);
}
