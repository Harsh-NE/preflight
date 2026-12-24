#!/usr/bin/env -S npx tsx
// Preflight CLI: scan (discover), check (prove), fix (write guards for IDE review), verify, undo.
import { Command, Option } from "commander";
import path from "node:path";
import { aiTriage, reviewJson, ConfigError, DEFAULT_AI_MODEL, loadConfig, renderFix, renderReport, renderScan, renderUndo, renderVerify, runCheck, runFix, runUndo, runVerify, SafetyError, saveLastCheck, scanExitCode, scanProject, startMockProxy, VERSION } from "@preflight/core";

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
  .option("--model <name>", "model used for dollar figures (gpt-6-luna, gpt-4o-mini, gpt-4o)")
  .option("--allow-remote", "allow more than 50 requests to a host that is not this machine")
  .option("--no-scan", "skip the static scan (routes must be listed in the config)")
  .option("--ai", "ask Gemini to review code the static scan could not settle (needs GEMINI_API_KEY)")
  .option("--ai-model <name>", "Gemini model for --ai", process.env.PREFLIGHT_AI_MODEL ?? DEFAULT_AI_MODEL)
  .addOption(new Option("--guards <list>", "hosted demo only: guards to switch on, e.g. abort-signal,retry-cap").hideHelp())
  .option("--json", "print the report as JSON on stdout")
  .option("--no-color", "plain text output")
  .option("--verbose", "show your app's output while it runs")
  .action(async (o) => {
    const progress = (msg: string) => {
      if (!o.json) process.stderr.write(`\x1b[2m· ${msg}\x1b[0m\n`.replace(/\x1b\[[0-9;]*m/g, o.color ? "$&" : ""));
    };
    try {
      const saved = {
        cmd: o.cmd,
        url: o.url,
        control: o.control,
        configFile: o.config,
        envFile: o.envFile,
        timeoutMs: o.timeout * 1000,
        allowRemote: Boolean(o.allowRemote),
        headers: o.guards ? { "x-preflight-guards": o.guards } : undefined,
        noScan: o.scan === false,
      };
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
        noScan: o.scan === false,
        ai: o.ai ? { apiKey: process.env.GEMINI_API_KEY, model: o.aiModel } : undefined,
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
      // remembered so `preflight fix` can cite the evidence and `preflight verify` can repeat the run
      if (!o.guards && report.routes.length) saveLastCheck(o.project, saved, report);
      if (o.json) process.stdout.write(JSON.stringify(report, null, 2) + "\n");
      else process.stdout.write(renderReport(report, { color: o.color && process.stdout.isTTY }));
      process.exitCode = report.exitCode;
    } catch (e) {
      if (e instanceof SafetyError || e instanceof ConfigError || /GEMINI_API_KEY/.test(String(e))) {
        process.stderr.write(`preflight: ${(e as Error).message}\n`);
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

program
  .command("scan")
  .description("Read the code (never run it) and list AI routes and cost risks with file and line")
  .argument("[dir]", "project folder", ".")
  .option("--ai", "ask Gemini to review what the static scan could not settle (needs GEMINI_API_KEY)")
  .option("--ai-model <name>", "Gemini model for --ai", process.env.PREFLIGHT_AI_MODEL ?? DEFAULT_AI_MODEL)
  .option("--ai-dry-run", "show what --ai would send, without sending anything")
  .option("--json", "print the result as JSON")
  .option("--no-color", "plain text output")
  .action(async (dir: string, o) => {
    const result = scanProject(dir);
    let ai: Parameters<typeof renderScan>[1]["ai"];
    if (o.ai || o.aiDryRun) {
      if (!o.aiDryRun && !process.env.GEMINI_API_KEY) {
        process.stderr.write("preflight: --ai needs GEMINI_API_KEY in the environment (or use --ai-dry-run to see what would be sent).\n");
        process.exitCode = 2;
        return;
      }
      const t = await aiTriage(result, {
        apiKey: process.env.GEMINI_API_KEY,
        model: o.aiModel,
        dryRun: Boolean(o.aiDryRun),
        cacheFile: path.join(path.resolve(dir), ".preflight", "ai-cache.json"),
        log: (m) => process.stderr.write(`· ${m}\n`),
      });
      result.findings.push(...t.added);
      ai = { model: o.aiModel, added: t.added.length, discarded: t.discarded, tokens: t.tokens, dryRun: t.dryRun, sent: t.sent };
    }
    if (o.json) process.stdout.write(JSON.stringify({ ...result, ai }, null, 2) + "\n");
    else process.stdout.write(renderScan(result, { color: o.color && process.stdout.isTTY, ai }));
    process.exitCode = scanExitCode(result);
  });

const fail = (e: unknown) => {
  if (e instanceof SafetyError || e instanceof ConfigError) process.stderr.write(`preflight: ${(e as Error).message}\n`);
  else process.stderr.write(`preflight: unexpected error: ${(e as Error).stack ?? e}\n`);
  process.exitCode = 2;
};

program
  .command("fix")
  .description("Write guards for what check proved, straight into your files, for review in your IDE's Source Control view")
  .option("--project <dir>", "project folder", ".")
  .option("--config <file>", "config file (default <project>/preflight.config.json)")
  .option("--dry-run", "print the diff and write nothing")
  .option("--force", "write even with uncommitted changes in those files, or without git")
  .option("--no-typecheck", "skip the before/after type check")
  .option("--json", "print the plan as JSON")
  .addOption(new Option("--plan-json", "print the changes for the VS Code extension and write nothing").hideHelp())
  .option("--no-color", "plain text output")
  .action(async (o) => {
    try {
      if (o.planJson) {
        const r = await runFix({ project: o.project, configFile: o.config, dryRun: true });
        process.stdout.write(JSON.stringify(reviewJson(r.plan, r.usedCheck)) + "\n");
        return;
      }
      const r = await runFix({ project: o.project, configFile: o.config, dryRun: Boolean(o.dryRun), force: Boolean(o.force), noTypecheck: o.typecheck === false, log: (m) => process.stderr.write(`\x1b[2m· ${m}\x1b[0m\n`) });
      if (o.json) process.stdout.write(JSON.stringify({ ...r, plan: { ...r.plan, files: [...r.plan.files.keys()] } }, null, 2) + "\n");
      else process.stdout.write(renderFix(r, { color: o.color && process.stdout.isTTY, dryRun: Boolean(o.dryRun), project: o.project }));
      process.exitCode = r.blocked ? 2 : 0;
    } catch (e) {
      fail(e);
    }
  });

program
  .command("verify")
  .description("Type-check what you kept from `preflight fix`, re-run the same attacks, and show before and after")
  .option("--project <dir>", "project folder", ".")
  .option("--cmd <command>", "command that starts your app (default: the one the last check used)")
  .option("--url <url>", "where the app answers (default: as in the last check)")
  .option("--env-file <file>", "extra environment variables for your app")
  .option("--json", "print the result as JSON")
  .option("--no-color", "plain text output")
  .option("--verbose", "show your app's output while it runs")
  .action(async (o) => {
    try {
      const v = await runVerify({
        project: o.project,
        overrides: { cmd: o.cmd, url: o.url, envFile: o.envFile },
        log: (m) => {
          if (!o.json) process.stderr.write(`\x1b[2m· ${m}\x1b[0m\n`);
        },
        appLog: o.verbose ? (l) => process.stderr.write(`  app | ${l}\n`) : undefined,
      });
      const { config } = loadConfig(path.resolve(o.project), v.options.configFile);
      const limits = { routeRpm: config.guards.routeRpm ?? config.guards.maxRpm * 2, maxRpm: config.guards.maxRpm };
      if (o.json) process.stdout.write(JSON.stringify(v, null, 2) + "\n");
      else process.stdout.write(renderVerify(v, { color: o.color && process.stdout.isTTY, limits }));
      process.exitCode = v.exitCode;
    } catch (e) {
      fail(e);
    }
  });

program
  .command("undo")
  .description("Put back the files the last `preflight fix` changed")
  .option("--project <dir>", "project folder", ".")
  .option("--force", "restore even files you edited after the fix")
  .action((o) => {
    process.stdout.write(renderUndo(runUndo({ project: o.project, force: Boolean(o.force) })));
  });

await program.parseAsync();
