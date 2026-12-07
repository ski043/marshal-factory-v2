/** Better Auth's client errors carry a machine-readable `code` only for the failures its plugins name. */
export const errorCodeOf = (error: object): string | null => ("code" in error && typeof error.code === "string" ? error.code : null);
