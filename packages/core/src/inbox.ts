import { z } from "zod";

export const ItemKey = z.string().min(1).max(400).brand<"ItemKey">();
export type ItemKey = z.infer<typeof ItemKey>;
