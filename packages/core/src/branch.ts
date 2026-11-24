/** factory/FAC-5 is the first attempt at FAC-5; factory/FAC-5-a2 the second. */
export const attemptBranch = (key: string, attempt: number) => (attempt > 1 ? `factory/${key}-a${attempt}` : `factory/${key}`);
