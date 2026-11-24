/** factory/FAC-5 is the first attempt at FAC-5; factory/FAC-5-a2 the second. */
export const attemptBranch = (key: string, attempt: number) => (attempt > 1 ? `factory/${key}-a${attempt}` : `factory/${key}`);

export const PR_TITLE_MAX = 256;
export const PR_BODY_MAX = 65_536;
