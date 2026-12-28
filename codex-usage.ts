import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { codexMetrics, type Metric } from "./usage-adapters.ts";

// As in Pi's Codex adapter, use the account claim for routing, not as
// proof of authentication. The server must accept this exact access token.
export function chatgptAccount(token: string): string | undefined {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return;
    const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString());
    const id = claims?.["https://api.openai.com/auth"]?.chatgpt_account_id;
    if (typeof id === "string" && id.trim()) return id;
  } catch { /* Opaque credential; cannot establish account. */ }
}

/** One isolated external-token session. Never fall back to the CLI's saved login. */
export async function readCodex(binary: string, accessToken: string, signal: AbortSignal): Promise<Metric[]> {
  const chatgptAccountId = chatgptAccount(accessToken);
  if (!isAbsolute(binary) || !chatgptAccountId) throw new Error("Codex account unavailable");
  const dir = await mkdtemp(join(tmpdir(), "pi-status-"));
  try {
    return await new Promise<Metric[]>((resolve, reject) => {
      signal.throwIfAborted();
      const child = spawn(binary, ["app-server", "--listen", "stdio://"], {
        cwd: dir, env: { HOME: dir, CODEX_HOME: dir, PATH: process.env.PATH }, stdio: ["pipe", "pipe", "ignore"], signal,
      });
      let expected = 1;
      let accepted = false;
      let authenticated = false;
      let buffer = "";
      let result: Metric[] | undefined;
      function stop() {
        expected = -1;
        child.kill("SIGKILL");
      }
      child.once("error", stop);
      child.stdin.once("error", stop);
      child.stdout.once("error", stop);
      child.once("close", () => result && !signal.aborted ? resolve(result) : reject(new Error("Codex read unavailable")));
      function send(method: string, params: unknown, id?: number) {
        child.stdin.write(JSON.stringify({ method, id, params }) + "\n");
      }
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        buffer += chunk;
        if (buffer.length > 1024 * 1024) return stop();
        while (expected > 0 && buffer.includes("\n")) {
          const end = buffer.indexOf("\n");
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 1);
          try {
            const message = JSON.parse(line);
            if (message.id === undefined) {
              if (message.method === "account/login/completed") {
                if (expected !== 2 || message.params?.success !== true) return stop();
                authenticated = true;
                if (accepted) send("account/rateLimits/read", undefined, ++expected);
              }
              if (message.method === "account/updated" && expected > 1 && message.params?.authMode !== "chatgptAuthTokens") return stop();
              continue;
            }
            if (message.method || message.id !== expected || message.error || !message.result) return stop();
            if (expected === 1) {
              send("initialized", undefined);
              send("account/login/start", { type: "chatgptAuthTokens", accessToken, chatgptAccountId }, ++expected);
            } else if (expected === 2) {
              if (message.result.type !== "chatgptAuthTokens") return stop();
              accepted = true;
              if (authenticated) send("account/rateLimits/read", undefined, ++expected);
            } else {
              result = codexMetrics(message.result);
              stop();
            }
          } catch { stop(); }
        }
      });
      send("initialize", { clientInfo: { name: "pi_status_bar", version: "1" }, capabilities: { experimentalApi: true } }, expected);
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
