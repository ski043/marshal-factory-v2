import { redact, SECRET_ENV } from "@factory/core";
import type { AgentEvent } from "@factory/events";

const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE|AUTH|DATABASE_URL/i;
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

  scrub(text: string): string {
    let out = text;
    for (const value of this.values) out = out.split(value).join(REDACTED);
    return out;
  }

  event(event: AgentEvent): AgentEvent {
    const scrubbed = deepMap(event, (text) => this.scrub(text));
    switch (scrubbed.type) {
      case "tool.started":
        return { ...scrubbed, payload: { ...scrubbed.payload, input: this.redact(scrubbed.payload.input) } };
      case "tool.finished":
        return { ...scrubbed, payload: { ...scrubbed.payload, output: this.redact(scrubbed.payload.output) } };
      default:
        return scrubbed;
    }
  }

  private redact(text: string): string {
    return redact(text, this.names, Number.POSITIVE_INFINITY);
  }
}

function deepMap<T>(value: T, map: (text: string) => string): T {
  if (typeof value === "string") return map(value) as T;
  if (Array.isArray(value)) return value.map((item) => deepMap(item, map)) as T;
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, deepMap(item, map)])) as T;
  return value;
}
