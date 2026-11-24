export const TEXT_MAX = 16_000;
export const MESSAGE_PART_MAX = 4_000;
export const PREVIEW_MAX = 8_000;
export const TITLE_MAX = 500;
export const SUMMARY_MAX = 2_000;
export const PATH_MAX = 300;
export const ID_MAX = 200;

/** Cuts `s` to at most `max` UTF-16 units, ending with an ellipsis when it cut. The zod `.max()`s count the same units. */
export const clip = (s: string, max: number) => (s.length <= max ? s : `${s.slice(0, max - 1)}…`);
