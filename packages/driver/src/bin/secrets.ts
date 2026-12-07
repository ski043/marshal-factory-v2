import { SECRET_ENV, SECRET_NAME, scrubCredentials } from "@factory/core";
import { type AgentEvent, clip, lineSpecFor } from "@factory/events";

const MIN_SECRET_LENGTH = 8;
const REDACTED = "[redacted]";

export class Secrets {
  private values: string[] = [];
  readonly names: readonly string[];

  /** `values` are secrets the env does not hold, such as the turn's model token from `input.json`. */
  constructor(env: NodeJS.ProcessEnv, values: readonly string[] = []) {
    const names = Object.keys(env).filter((name) => SECRET_NAME.test(name) || SECRET_ENV.includes(name));
    this.names = [...new Set([...names, ...SECRET_ENV])];
    for (const value of [...names.map((name) => env[name] ?? ""), ...values]) this.add(value);
  }

  private add(value: string): void {
    if (value.length < MIN_SECRET_LENGTH || this.values.includes(value)) return;
    this.values = [...this.values, value].sort((a, b) => b.length - a.length);
  }

  /** Scrubs before cutting, so a cut never leaves part of a secret the scrub can no longer match. */
  tail(text: string, chars: number): string {
    return this.scrub(text).slice(-chars);
  }

  scrub(text: string): string {
    let out = text;
    for (const value of this.values) out = out.split(value).join(REDACTED);
    return out;
  }

  event(event: AgentEvent): AgentEvent {
    return fitToSchema(this.scrubbed(deepMap(event, (text) => this.scrub(text))));
  }

  private scrubbed(event: AgentEvent): AgentEvent {
    switch (event.type) {
      case "tool.started":
        return { ...event, payload: { ...event.payload, input: scrubCredentials(event.payload.input, this.names) } };
      case "tool.finished":
        return { ...event, payload: { ...event.payload, output: scrubCredentials(event.payload.output, this.names) } };
      default:
        return event;
    }
  }
}

function fitToSchema(event: AgentEvent): AgentEvent {
  const parsed = lineSpecFor(event.type)?.payload.safeParse(event.payload);
  if (!parsed || parsed.success) return event;
  let payload: unknown = event.payload;
  for (const issue of parsed.error.issues) {
    if (issue.code === "too_big" && issue.origin === "string") payload = clipAt(payload, issue.path, Number(issue.maximum));
  }
  return { ...event, payload } as AgentEvent;
}

function clipAt(value: unknown, path: readonly PropertyKey[], max: number): unknown {
  if (path.length === 0) return typeof value === "string" ? clip(value, max) : value;
  const [key, ...rest] = path;
  if (Array.isArray(value)) return value.map((item, i) => (i === key ? clipAt(item, rest, max) : item));
  if (value === null || typeof value !== "object") return value;
  const record = value as Record<PropertyKey, unknown>;
  return { ...record, [key as PropertyKey]: clipAt(record[key as PropertyKey], rest, max) };
}

function deepMap<T>(value: T, map: (text: string) => string): T {
  if (typeof value === "string") return map(value) as T;
  if (Array.isArray(value)) return value.map((item) => deepMap(item, map)) as T;
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, deepMap(item, map)])) as T;
  return value;
}
