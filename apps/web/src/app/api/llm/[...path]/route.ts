import { handleLlm } from "../../../../llm/proxy";
import { llmProxyDeps } from "../../../../services";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const handle = (request: Request) => handleLlm(request, llmProxyDeps());

export { handle as GET, handle as HEAD, handle as POST };
