#!/usr/bin/env -S npx tsx
// Preflight CLI. Phase 1: `check` (prove) and `proxy`. `fix` and `scan` arrive in phases 2–3.
import { Command, Option } from "commander";
import { ConfigError, renderReport, runCheck, SafetyError, startMockProxy, VERSION } from "@preflight/core";

const program = new Command();
program.name("preflight").description("Crash-test your AI app's bill before you ship.").version(VERSION);

const int = (v: string) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new Error(`expected a whole number, got "${v}"`);
  return n;
};

program
  .command("check")
  .description("Start your app with a $0 mock AI provider, attack it, and report what it would cost")
  .option("--project <dir>", "project folder (holds preflight.config.json; --cmd runs here)", ".")
  .option("--cmd <command>", 'command that starts your app, e.g. "npm run dev"')
  .option("--url <url>", "where the app answers (default http://localhost:3000, or what the dev server prints)")
  .option("--control <url>", "control endpoint of a mock provider that is already running (hosted demos)")
  .option("--config <file>", "config file (default <project>/preflight.config.json)")
  .option("--env-file <file>", "extra environment variables for your app (KEY=VALUE lines)")
  .option("--timeout <seconds>", "how long to wait for the app to start", int, 90)
  .option("--requests <n>", "requests in the bot flood", int)
  .option("--bots <n>", "fake client identities in the header-spoofing probe", int)
  .option("--concurrency <n>", "requests in flight at once", int)
  .option("--payload-chars <n>", "size of the oversized prompt", int)
  .option("--max-rpm <n>", "requests per minute a client may make before it should be blocked", int)
  .option("--max-retries <n>", "retries allowed after a provider 429", int)
  .option("--model <name>", "model used for dollar figures (gpt-4o-mini, gpt-4o)")
  .option("--allow-remote", "allow more than 50 requests to a host that is not this machine")
  .addOption(new Option("--guards <list>", "hosted demo only: guards to switch on, e.g. abort-signal,retry-cap").hideHelp())
  .option("--json", "print the report as JSON on stdout")
  .option("--no-color", "plain text output")
  .option("--verbose", "show your app's output while it runs")
  .action(async (o) => {
    const progress = (msg: string) => {
      if (!o.json) process.stderr.write(`\x1b[2m· ${msg}\x1b[0m\n`.replace(/\x1b\[[0-9;]*m/g, o.color ? "$&" : ""));
    };
    try {
      const report = await runCheck({
        project: o.project,
        cmd: o.cmd,
        url: o.url,
        control: o.control,
        configFile: o.config,
        envFile: o.envFile,
        timeoutMs: o.timeout * 1000,
        allowRemote: Boolean(o.allowRemote),
        headers: o.guards ? { "x-preflight-guards": o.guards } : undefined,
        log: progress,
        appLog: o.verbose ? (l) => process.stderr.write(`  app | ${l}\n`) : undefined,
        override: (c) => {
          if (o.requests !== undefined) c.probes.requests = o.requests;
          if (o.bots !== undefined) c.probes.bots = o.bots;
          if (o.concurrency !== undefined) c.probes.concurrency = o.concurrency;
          if (o.payloadChars !== undefined) c.probes.payloadChars = o.payloadChars;
          if (o.maxRpm !== undefined) c.guards.maxRpm = o.maxRpm;
          if (o.maxRetries !== undefined) c.guards.maxRetries = o.maxRetries;
          if (o.model) c.pricing.model = o.model;
        },
      });
      if (o.json) process.stdout.write(JSON.stringify(report, null, 2) + "\n");
      else process.stdout.write(renderReport(report, { color: o.color && process.stdout.isTTY }));
      process.exitCode = report.exitCode;
    } catch (e) {
      if (e instanceof SafetyError || e instanceof ConfigError) {
        process.stderr.write(`preflight: ${e.message}\n`);
        process.exitCode = 2;
        return;
      }
      process.stderr.write(`preflight: unexpected error: ${(e as Error).stack ?? e}\n`);
      process.exitCode = 2;
    }
  });

program
  .command("proxy")
  .description("Run the metering mock AI provider on its own")
  .option("-p, --port <port>", "port", "4100")
  .action(async (opts: { port: string }) => {
    const proxy = await startMockProxy({ port: Number(opts.port) });
    console.log(`mock provider on ${proxy.baseUrl}`);
    console.log(`OPENAI_BASE_URL=${proxy.openAiBaseUrl} OPENAI_API_KEY=preflight-mock-key`);
  });

for (const name of ["fix", "scan"]) {
  program
    .command(name)
    .description("(coming in the next build phase)")
    .action(() => {
      console.error(`preflight ${name} is not built yet. See the implementation plan, section 12.`);
      process.exitCode = 2;
    });
}

await program.parseAsync();
