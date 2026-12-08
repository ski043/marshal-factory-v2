import { slackDeps } from "../../../../slack/deps";
import { handleSlack } from "../../../../slack/handler";

export const POST = (request: Request) => handleSlack(request, "interactions", slackDeps());
