export interface LinearState {
  id: string;
  name: string;
  type: string;
  position: number;
}

export type WantedState = "in_progress" | "in_review" | "todo" | "done";

/** The default workflow's name first, so a team that renamed nothing lands where V1 put issues; else the first state of the type. */
const WANTED: Readonly<Record<WantedState, { name: string; type: string | null }>> = {
  in_progress: { name: "In Progress", type: "started" },
  // Many teams have no review state; then the issue stays where it is.
  in_review: { name: "In Review", type: null },
  todo: { name: "Todo", type: "unstarted" },
  done: { name: "Done", type: "completed" },
};

export function pickState(states: readonly LinearState[], want: WantedState): LinearState | null {
  const { name, type } = WANTED[want];
  const named = states.find((s) => s.name.toLowerCase() === name.toLowerCase());
  if (named) return named;
  return type ? ([...states].filter((s) => s.type === type).sort((a, b) => a.position - b.position)[0] ?? null) : null;
}
