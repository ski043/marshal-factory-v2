/** factory/FAC-5 is the first attempt at FAC-5; factory/FAC-5-a2 the second. */
export const attemptBranch = (key: string, attempt: number) => (attempt > 1 ? `factory/${key}-a${attempt}` : `factory/${key}`);

export const PR_TITLE_MAX = 256;
export const PR_BODY_MAX = 65_536;

export interface ChangeLimits {
  maxFiles: number;
  maxBytes: number;
  maxFileBytes: number;
}

/** What one PR may carry: the driver truncates past these, and the host refuses a set that exceeds them. */
export const CHANGE_LIMITS: ChangeLimits = { maxFiles: 2_000, maxBytes: 40 * 1024 * 1024, maxFileBytes: 20 * 1024 * 1024 };
