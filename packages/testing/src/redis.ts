import { spawn, spawnSync } from "node:child_process";
import { createConnection } from "node:net";

const IMAGE = "redis:7.4-alpine";
const READY_TIMEOUT_MS = 30_000;

let server: Promise<string> | undefined;

/** A throwaway Redis per test process, standing in for Render Key Value. */
export function redisServer(): Promise<string> {
  server ??= startContainer();
  return server;
}

function docker(...args: string[]) {
  const result = spawnSync("docker", args, { encoding: "utf8" });
  if (result.error || result.status !== 0) throw new Error(`Redis tests need a running Docker with the ${IMAGE} image.\ndocker ${args.join(" ")}: ${result.error?.message ?? result.stderr.trim()}`);
  return result.stdout.trim();
}

async function startContainer(): Promise<string> {
  const id = docker("run", "-d", "--rm", "--label", "software-factory-test=1", "-p", "127.0.0.1::6379", IMAGE);
  spawn("sh", ["-c", `while kill -0 ${process.pid} 2>/dev/null; do sleep 1; done; docker rm -f ${id}`], { detached: true, stdio: "ignore" }).unref();
  const port = Number(docker("port", id, "6379/tcp").split("\n")[0]?.split(":").at(-1));
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (!(await answersPing(port))) {
    if (Date.now() > deadline) throw new Error(`${IMAGE} did not answer PING within ${READY_TIMEOUT_MS / 1000} s`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return `redis://127.0.0.1:${port}`;
}

function answersPing(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port }, () => socket.write("PING\r\n"));
    socket.once("data", (data) => {
      socket.destroy();
      resolve(data.toString().startsWith("+PONG"));
    });
    socket.once("error", () => resolve(false));
  });
}
