import { renderTasks, workflowSlug } from "@factory/sandbox";
import { tick } from "./tick";

const apiKey = process.env.RENDER_API_KEY;
if (!apiKey) throw new Error("the reconcile cron needs RENDER_API_KEY in its environment");
const started = await tick(renderTasks(apiKey, await workflowSlug(apiKey, process.env)), new Date());
console.info(JSON.stringify({ level: "info", component: "reconcile-cron", msg: "reconcile started", ...started }));
