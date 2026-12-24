import { spawn, spawnSync, type ChildProcess } from "node:child_process";

export interface RunningApp {
  /** Where the app answered (may differ from the requested URL if the dev server picked another port). */
  url: string;
  logs(): string[];
  stop(): Promise<void>;
}

export class AppStartError extends Error {
  readonly logTail: string[];
  constructor(message: string, logTail: string[]) {
    super(message);
    this.logTail = logTail;
  }
}

const LOG_LINES = 50;
const URL_IN_LOG = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(\d{2,5})/i;
const MISSING_ENV = /\b([A-Z][A-Z0-9_]{2,})\b[^\n]*(?:is not defined|is missing|missing|undefined|required)/;

/**
 * Starts the user's app with AI provider URLs pointed at the mock, waits until it answers,
 * and stops the whole process tree afterwards (on Windows too).
 */
export async function startApp(opts: {
  cmd: string;
  cwd: string;
  url: string;
  urlGiven: boolean;
  env: Record<string, string>;
  timeoutMs: number;
  onLog?: (line: string) => void;
}): Promise<RunningApp> {
  const tail: string[] = [];
  let detectedUrl: string | null = null;
  let exited: { code: number | null; signal: string | null } | null = null;

  const child: ChildProcess = spawn(opts.cmd, {
    cwd: opts.cwd,
    shell: true,
    env: { ...process.env, ...opts.env, FORCE_COLOR: "0", NO_COLOR: "1" },
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
    windowsHide: true,
  });

  const onData = (buf: Buffer) => {
    for (const raw of buf.toString("utf8").split(/\r?\n/)) {
      const line = raw.replace(/\x1b\[[0-9;]*m/g, "").trimEnd();
      if (!line) continue;
      tail.push(line);
      if (tail.length > LOG_LINES) tail.shift();
      opts.onLog?.(line);
      if (!opts.urlGiven && !detectedUrl) {
        const m = line.match(URL_IN_LOG);
        if (m) detectedUrl = `http://localhost:${m[1]}`;
      }
    }
  };
  child.stdout?.on("data", onData);
  child.stderr?.on("data", onData);
  child.on("exit", (code, signal) => (exited = { code, signal }));

  const stop = () => killTree(child);
  const deadline = Date.now() + opts.timeoutMs;

  while (Date.now() < deadline) {
    if (exited) {
      const e = exited as { code: number | null; signal: string | null };
      throw new AppStartError(`The app exited before it was ready (exit code ${e.code ?? e.signal}).${hint(tail)}`, [...tail]);
    }
    const url = detectedUrl ?? opts.url;
    try {
      await fetch(url, { signal: AbortSignal.timeout(5000), redirect: "manual" });
      // Any HTTP answer means the server is up, even a 404 on "/".
      return { url, logs: () => [...tail], stop };
    } catch {
      await new Promise((r) => setTimeout(r, 400));
    }
  }
  await stop();
  throw new AppStartError(
    `The app did not answer at ${detectedUrl ?? opts.url} within ${Math.round(opts.timeoutMs / 1000)} s. ` +
      `Pass --url if it runs on another address, or --timeout to wait longer.${hint(tail)}`,
    [...tail],
  );
}

function hint(tail: string[]): string {
  const text = tail.join("\n");
  if (/EADDRINUSE/i.test(text)) return " The port is already in use: stop the other server or pass --url.";
  const env = text.match(MISSING_ENV);
  if (env) return ` It may need ${env[1]}: add it with --env-file <file>.`;
  if (/Cannot find module|MODULE_NOT_FOUND|not recognized as an internal or external command|command not found/i.test(text))
    return " Dependencies may not be installed: run your package manager's install first.";
  return "";
}

/** Stops the app and everything it started (dev servers spawn children). */
export async function killTree(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.pid === undefined) return;
  const pid = child.pid;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
  } else {
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      try {
        child.kill("SIGTERM");
      } catch {}
    }
  }
  await new Promise<void>((resolve) => {
    if (child.exitCode !== null) return resolve();
    const t = setTimeout(() => {
      if (process.platform !== "win32") {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {}
      }
      resolve();
    }, 4000);
    child.once("exit", () => {
      clearTimeout(t);
      resolve();
    });
  });
}

/** Parses KEY=VALUE lines from an env file (no interpolation). */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}
