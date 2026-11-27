/** What the App needs, in one place: the manifest asks for it and the setup checklist compares GitHub against it. */
export const REQUIRED_APP_CONFIG = {
  permissions: { contents: "write", pull_requests: "write", metadata: "read", checks: "read", statuses: "read", actions: "read" },
  events: [],
} as const satisfies { permissions: Readonly<Record<string, "read" | "write">>; events: readonly string[] };

export type AppPermission = keyof typeof REQUIRED_APP_CONFIG.permissions;

const LEVEL_RANK = { read: 1, write: 2 } as const;

/** The required permissions `granted` lacks or holds below the required level, in REQUIRED_APP_CONFIG order. */
export function missingPermissions(granted: Readonly<Record<string, string>>): AppPermission[] {
  return (Object.entries(REQUIRED_APP_CONFIG.permissions) as [AppPermission, "read" | "write"][])
    .filter(([name, level]) => (LEVEL_RANK[granted[name] as "read" | "write"] ?? 0) < LEVEL_RANK[level])
    .map(([name]) => name);
}
