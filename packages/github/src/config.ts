export const REQUIRED_APP_CONFIG = {
  permissions: { contents: "write", pull_requests: "write", metadata: "read", checks: "read", statuses: "read", actions: "read" },
  events: [],
} as const satisfies { permissions: Readonly<Record<string, "read" | "write">>; events: readonly string[] };

export type AppPermission = keyof typeof REQUIRED_APP_CONFIG.permissions;

const LEVEL_RANK = { read: 1, write: 2 } as const;

export function missingPermissions(granted: Readonly<Record<string, string>>): AppPermission[] {
  return (Object.entries(REQUIRED_APP_CONFIG.permissions) as [AppPermission, "read" | "write"][])
    .filter(([name, level]) => (LEVEL_RANK[granted[name] as "read" | "write"] ?? 0) < LEVEL_RANK[level])
    .map(([name]) => name);
}
