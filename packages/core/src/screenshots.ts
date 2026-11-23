import { z } from "zod";
import { matchesAny } from "./globs";

// Browser screenshots the agent attaches to its pr assessment, so the owner sees what the agent saw.
// Only what the assessment schema and the merge decision need lives here; storing and serving the
// images belongs to the packages that do I/O.

/** Where the sandbox's headless browser writes its screenshots. */
export const SCREENSHOT_DIR = "/work/browser";
export const MAX_SCREENSHOTS = 6;

export const screenshotRefSchema = z.object({
  file: z.string().min(1).max(200).describe(`The screenshot file the playwright server wrote, relative to ${SCREENSHOT_DIR} or absolute inside it.`),
  caption: z.string().min(1).max(300).describe("What the screenshot shows: the page, the state, and what to look for."),
});
export type ScreenshotRef = z.infer<typeof screenshotRefSchema>;

export const screenshotsInputSchema = z.array(screenshotRefSchema).max(MAX_SCREENSHOTS);

/** Files whose change shows on a page or screen. */
export const UI_GLOBS = ["**/*.tsx", "**/*.jsx", "**/*.vue", "**/*.svelte", "**/*.astro", "**/*.html", "**/*.css", "**/*.scss", "**/*.sass", "**/*.less"];

/** The changed files a merge should have screenshots for. */
export const uiFiles = (paths: readonly string[]) => paths.filter((path) => matchesAny(path, UI_GLOBS));
