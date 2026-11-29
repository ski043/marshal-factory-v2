import { z } from "zod";

/**
 * `<kind>:<job>#<attempt>:<instance>`. The instance is the fact that made the item: a question id, a decision's head sha, the
 * failing stage move id, a merge id, the latest turn id, the driver's `since`. A new instance is a new key.
 */
export const ItemKey = z.string().min(1).max(400).brand<"ItemKey">();
export type ItemKey = z.infer<typeof ItemKey>;
