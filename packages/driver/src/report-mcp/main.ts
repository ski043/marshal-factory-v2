import { assessmentInputSchema, normalizeAssessment, REPORTED_STAGES } from "@factory/core";
import { PrRequest, StageReport, SUMMARY_MAX, TEXT_MAX, TITLE_MAX } from "@factory/events";
import { createConnection } from "node:net";
import { basename, dirname } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import { CHECKOUT_ENV, REPORT_SOCKET_ENV, type ReportReply, type ReportRequest } from "../protocol";
import { checkoutRecipeIssue } from "./recipe-gate";

const NOT_LISTENING = "The factory is not listening. End your turn.";

// Flat object schemas: the model API refuses a top-level oneOf, so the waiting-needs-a-question rule is checked by StageReport after the call.
const TOOLS = [
  {
    name: "report_stage",
    description:
      "Report the job's current stage. Call it at every stage change. For stage waiting, also pass a question with 2 or 3 options for the owner, then end your turn.",
    inputSchema: {
      type: "object",
      properties: {
        stage: { type: "string", enum: [...REPORTED_STAGES] },
        summary: { type: "string", maxLength: SUMMARY_MAX, description: "One or two sentences on what you are doing or found." },
        question: {
          type: "object",
          description: "Only for stage waiting: what you need the owner to decide.",
          properties: {
            text: { type: "string", maxLength: SUMMARY_MAX },
            options: { type: "array", items: { type: "string", maxLength: TITLE_MAX }, minItems: 2, maxItems: 3 },
          },
          required: ["text", "options"],
          additionalProperties: false,
        },
      },
      required: ["stage", "summary"],
      additionalProperties: false,
    },
  },
  {
    name: "request_pr",
    description: "Ask the factory to open a pull request for the work in this checkout. Call it once, when the work is done and checks pass. Then end your turn.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", minLength: 1, maxLength: 200 },
        body: { type: "string", maxLength: TEXT_MAX },
        assessment: { ...z.toJSONSchema(assessmentInputSchema, { io: "input", unrepresentable: "any" }), description: "Your assessment of the work: the factory decides whether to merge from it." },
      },
      required: ["title", "body", "assessment"],
      additionalProperties: false,
    },
  },
] as const;

const PrRequestArgs = z
  .strictObject({ title: PrRequest.shape.title, body: PrRequest.shape.body, assessment: assessmentInputSchema })
  .transform(({ assessment, ...rest }) => {
    const { screenshots: _, ...normalized } = normalizeAssessment(assessment);
    return PrRequest.parse({ ...rest, assessment: normalized });
  });

const text = (message: string, isError = false) => ({ content: [{ type: "text", text: message }], ...(isError ? { isError: true } : {}) });

function toRequest(name: unknown, args: unknown): ReportRequest | string {
  const parsed = name === "report_stage" ? StageReport.safeParse(args) : name === "request_pr" ? PrRequestArgs.safeParse(args) : null;
  if (!parsed) return `There is no tool ${JSON.stringify(name)}.`;
  if (!parsed.success) return `Invalid arguments: ${z.prettifyError(parsed.error)}`;
  return name === "report_stage" ? { tool: "report_stage", args: parsed.data as StageReport } : { tool: "request_pr", args: parsed.data as PrRequest };
}

function ask(socket: string, request: ReportRequest): Promise<ReportReply> {
  return new Promise((resolve) => {
    let buffered = "";
    process.chdir(dirname(socket));
    const connection = createConnection({ path: basename(socket) }, () => connection.write(`${JSON.stringify(request)}\n`));
    connection.setEncoding("utf8");
    connection.on("data", (data: string) => (buffered += data));
    connection.on("error", () => resolve({ ok: false, error: NOT_LISTENING }));
    connection.on("close", () => {
      try {
        resolve(JSON.parse(buffered.trim()) as ReportReply);
      } catch {
        resolve({ ok: false, error: NOT_LISTENING });
      }
    });
  });
}

async function call(params: { name?: unknown; arguments?: unknown }) {
  const request = toRequest(params.name, params.arguments ?? {});
  if (typeof request === "string") return text(request, true);
  const recipeIssue = request.tool === "request_pr" ? checkoutRecipeIssue(process.env[CHECKOUT_ENV]) : null;
  if (recipeIssue) return text(recipeIssue, true);
  const socket = process.env[REPORT_SOCKET_ENV];
  if (!socket) return text(NOT_LISTENING, true);
  const reply = await ask(socket, request);
  return reply.ok ? text(`Recorded as event ${reply.seq}.`) : text(reply.error, true);
}

const send = (frame: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);

async function handle(message: { id?: string | number; method?: string; params?: Record<string, unknown> }) {
  if (message.id === undefined || message.method === undefined) return;
  const { id, method, params = {} } = message;
  switch (method) {
    case "initialize":
      return send({ id, result: { protocolVersion: params.protocolVersion ?? "2025-06-18", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "factory", version: "1.0.0" } } });
    case "ping":
      return send({ id, result: {} });
    case "tools/list":
      return send({ id, result: { tools: TOOLS } });
    case "tools/call":
      return send({ id, result: await call(params) });
    default:
      return send({ id, error: { code: -32601, message: `${method} is not supported` } });
  }
}

createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", (line) => {
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (typeof message === "object" && message !== null) void handle(message as Parameters<typeof handle>[0]);
});
