#!/usr/bin/env -S npx tsx
// Preflight CLI: scan (discover), check (prove), fix (write guards for IDE review), verify, undo.
import { Command, Option } from "commander";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { reviewJson, ConfigError, DEFAULT_AI_MODEL, loadConfig, renderFix, renderReport, renderScan, renderUndo, renderVerify, runCheck, runFix, runUndo, runVerify, SafetyError, saveLastCheck, scanExitCode, scanProject, startMockProxy, VERSION } from "@preflight/core";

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
  .option("--ai [provider]", "AI review of what the static scan could not settle, checked by the live attacks: local (Ollama on this machine, see `preflight model pull`), gemini (needs GEMINI_API_KEY), or bare --ai to pick local if pulled, else gemini")
  .option("--ai-model <name>", "model for --ai (default: the pulled preflight-reviewer for local, " + DEFAULT_AI_MODEL + " for gemini)")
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
        ai: aiChoice(o),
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
  .option("--ai [provider]", "AI review of what the static scan could not settle: local (Ollama on this machine), gemini (needs GEMINI_API_KEY), or bare --ai to pick local if pulled, else gemini")
  .option("--ai-model <name>", "model for --ai (default: the pulled preflight-reviewer for local, " + DEFAULT_AI_MODEL + " for gemini)")
  .option("--ai-dry-run", "gemini: show what --ai would send, without sending anything")
  .option("--json", "print the result as JSON")
  .option("--no-color", "plain text output")
  .action(async (dir: string, o) => {
    const result = scanProject(dir);
    let ai: Parameters<typeof renderScan>[1]["ai"];
    let choice: ReturnType<typeof aiChoice>;
    try {
      choice = aiChoice(o);
    } catch (e) {
      return fail(e);
    }
    if (o.aiDryRun) {
      // what --ai gemini would send: each route's slice (keys masked), nothing sent
      const { sliceProject } = await import("@preflight/core/slm/slice");
      const { maskSlice } = await import("@preflight/core/slm/gemini");
      const { slices } = sliceProject(path.resolve(dir), { scan: result });
      const sent = slices.map((s) => ({ findingId: s.route, files: [...new Set([...s.user.matchAll(/^=== (.+) ===$/gm)].map((m) => m[1]))], chars: maskSlice(s.user).length }));
      ai = { model: o.aiModel ?? process.env.PREFLIGHT_AI_MODEL ?? DEFAULT_AI_MODEL, added: 0, discarded: [], tokens: { input: 0, output: 0 }, dryRun: true, sent };
    } else if (choice) {
      const remote = choice.provider === "gemini";
      if (remote && !choice.apiKey) {
        process.stderr.write("preflight: --ai gemini needs GEMINI_API_KEY in the environment (or use --ai-dry-run to see what would be sent).\n");
        process.exitCode = 2;
        return;
      }
      try {
        const { localReview } = await import("@preflight/core/slm/review");
        const { geminiChat } = await import("@preflight/core/slm/gemini");
        const t = await localReview(result, path.resolve(dir), {
          model: choice.model!,
          remote,
          chat: remote ? (m, msgs) => geminiChat(m, msgs, { apiKey: choice!.apiKey! }) : undefined,
          log: (m) => process.stderr.write(`· ${m}\n`),
          proposalsFile: path.join(path.resolve(dir), ".preflight", "rules.proposed.json"),
        });
        if (t.errors.length) process.stderr.write(`preflight: ${remote ? "Gemini" : "local model"}: ${t.errors[0].error}\n`);
        result.findings.push(...t.added);
        ai = { model: remote ? choice.model! : `local ${t.model}`, added: t.added.length, discarded: t.dropped.map((d) => ({ findingId: d.route, reason: d.reason })), tokens: t.tokens };
        if (t.proposals.length) process.stderr.write(`· ${t.proposals.length} proposed rule${t.proposals.length === 1 ? "" : "s"} written to .preflight/rules.proposed.json (review before adding)\n`);
      } catch (e) {
        return fail(e);
      }
    }
    if (o.json) process.stdout.write(JSON.stringify({ ...result, ai }, null, 2) + "\n");
    else process.stdout.write(renderScan(result, { color: o.color && process.stdout.isTTY, ai }));
    process.exitCode = scanExitCode(result);
  });

/**
 * --ai local | gemini | off, or --ai alone (auto: the pulled local model if there is one, else Gemini
 * when GEMINI_API_KEY is set). Either way the model only adds REVIEW pointers, which the checker and
 * the live attacks then confirm or refute; fixes and PASS/FAIL never come from it.
 */
function aiChoice(o: { ai?: boolean | string; aiModel?: string; aiDryRun?: boolean }): { provider: "gemini" | "local"; apiKey?: string; model?: string } | undefined {
  if (!o.ai || o.ai === "off" || o.ai === "none") return undefined;
  let provider: "gemini" | "local" | null = o.ai === "gemini" ? "gemini" : o.ai === "local" ? "local" : null;
  if (o.ai === true || o.ai === "auto") {
    if (o.aiModel || installedLocalModel()) provider = "local";
    else if (process.env.GEMINI_API_KEY) provider = "gemini";
    else throw new ConfigError("--ai needs a model: run `preflight model pull` for the local one (code stays on this machine), or set GEMINI_API_KEY to use Gemini");
  }
  if (!provider) throw new ConfigError(`--ai must be local, gemini, auto or off, not "${o.ai}"`);
  if (provider === "gemini") {
    if (!process.env.GEMINI_API_KEY && !o.aiDryRun) throw new ConfigError("--ai gemini needs GEMINI_API_KEY in the environment (export it; never put it in a file you commit)");
    return { provider, apiKey: process.env.GEMINI_API_KEY, model: o.aiModel ?? process.env.PREFLIGHT_AI_MODEL ?? DEFAULT_AI_MODEL };
  }
  const model = o.aiModel ?? installedLocalModel();
  if (!model) throw new ConfigError("--ai local needs the model: run `preflight model pull` first (or pass --ai-model <ollama tag>)");
  return { provider, model };
}

const model = program.command("model").description("The local review model (runs in Ollama on this machine; never sends code anywhere)");

model
  .command("pull")
  .description("Download the pinned model from Hugging Face, verify its SHA-256, and add it to Ollama")
  .option("--manifest <file>", "a model manifest (default: the one this Preflight was evaluated with)")
  .option("--from-file <gguf>", "use a .gguf you already downloaded (it must match the manifest's SHA-256)")
  .action(async (o) => {
    try {
      const { loadManifest, modelPull, DEFAULT_MANIFEST } = await import("@preflight/core/slm/model");
      const m = loadManifest(o.manifest ?? DEFAULT_MANIFEST);
      const r = await modelPull(m, { fromFile: o.fromFile, log: (s) => process.stderr.write(`· ${s}\n`) });
      process.stdout.write(`${r.tag}\nnext: preflight scan --ai local   (or: preflight check --ai local)\n`);
    } catch (e) {
      fail(e);
    }
  });

model
  .command("eval")
  .description("Score a model on dataset rows (pointer precision and recall, negatives, decoys), checked like --ai local")
  .requiredOption("--data <jsonl>", "dataset rows, e.g. dataset/test.jsonl")
  .option("--model <tag>", "Ollama tag (default: the pulled preflight-reviewer); repeat to compare, e.g. a base model", (v: string, acc: string[]) => [...acc, v], [] as string[])
  .option("--base <name>", "only rows from this base (repeatable)", (v: string, acc: string[]) => [...acc, v], [] as string[])
  .option("--limit <n>", "only the first n rows", int)
  .option("--timeout <seconds>", "time limit per answer (default 600, or PREFLIGHT_OLLAMA_TIMEOUT)", int)
  .option("--out <file>", "write the full report (with every prediction) as JSON")
  .action(async (o) => {
    try {
      const { runEval, evalTable } = await import("@preflight/core/slm/eval");
      const models: string[] = o.model.length ? o.model : [installedLocalModel() ?? ""];
      if (!models[0]) throw new ConfigError("no model: run `preflight model pull` first, or pass --model <ollama tag>");
      const reports = [];
      for (const m of models) {
        process.stderr.write(`· ${m} on ${o.data} …\n`);
        reports.push(await runEval(o.data, { model: m, limit: o.limit, bases: o.base, timeoutMs: o.timeout ? o.timeout * 1000 : undefined, log: (s) => process.stderr.write(`· ${s}\n`) }));
      }
      process.stdout.write(evalTable(reports));
      if (o.out) {
        fs.writeFileSync(o.out, JSON.stringify(reports.length === 1 ? reports[0] : reports, null, 2) + "\n");
        process.stderr.write(`· full report: ${o.out}\n`);
      }
    } catch (e) {
      fail(e);
    }
  });

function installedLocalModel(): string | null {
  try {
    const dir = process.env.PREFLIGHT_HOME ? path.join(process.env.PREFLIGHT_HOME, "models") : path.join(os.homedir(), ".preflight", "models");
    return (JSON.parse(fs.readFileSync(path.join(dir, "installed.json"), "utf8")) as { tag?: string }).tag ?? null;
  } catch {
    return null;
  }
}

const fail = (e: unknown) => {
  const known = e instanceof SafetyError || e instanceof ConfigError || ["ManifestError", "OllamaError"].includes((e as Error)?.constructor?.name);
  if (known) process.stderr.write(`preflight: ${(e as Error).message}\n`);
  else process.stderr.write(`preflight: unexpected error: ${(e as Error).stack ?? e}\n`);
  process.exitCode = 2;
};

program
  .command("fix")
  .description("Write guards for what check proved, straight into your files, for review in your IDE's Source Control view")
  .option("--project <dir>", "project folder", ".")
  .option("--config <file>", "config file (default <project>/preflight.config.json)")
  .option("--dry-run", "print the diff and write nothing")
  .option("--style <style>", "inline: write the rate limit and input cap into each route (default); helper: one shared lib/preflight-guard.ts and withPreflight()", "inline")
  .option("--force", "write even with uncommitted changes in those files, or without git")
  .option("--no-typecheck", "skip the before/after type check")
  .option("--json", "print the plan as JSON")
  .addOption(new Option("--plan-json", "print the changes for the VS Code extension and write nothing").hideHelp())
  .option("--no-color", "plain text output")
  .action(async (o) => {
    try {
      if (o.planJson) {
        const r = await runFix({ project: o.project, configFile: o.config, style: o.style === "helper" ? "helper" : "inline", dryRun: true });
        process.stdout.write(JSON.stringify(reviewJson(r.plan, r.usedCheck)) + "\n");
        return;
      }
      if (o.style !== "inline" && o.style !== "helper") throw new ConfigError(`--style must be inline or helper, not "${o.style}"`);
      const r = await runFix({ project: o.project, configFile: o.config, style: o.style, dryRun: Boolean(o.dryRun), force: Boolean(o.force), noTypecheck: o.typecheck === false, log: (m) => process.stderr.write(`\x1b[2m· ${m}\x1b[0m\n`) });
      if (o.json) process.stdout.write(JSON.stringify({ ...r, plan: { ...r.plan, files: [...r.plan.files.keys()] } }, null, 2) + "\n");
      else process.stdout.write(renderFix(r, { color: o.color && process.stdout.isTTY, dryRun: Boolean(o.dryRun), project: o.project }));
      process.exitCode = r.blocked ? 2 : 0;
    } catch (e) {
      fail(e);
    }
  });

program
  .command("slices")
  .description("Show what the local model reads for each route: the handler, its helpers and wrappers, numbered as in the files")
  .option("--project <dir>", "project folder", ".")
  .option("--route <path>", "only this route")
  .option("--json", "print the slices as JSON")
  .action(async (o) => {
    try {
      const { sliceProject } = await import("@preflight/core/slm/slice");
      const { slices } = sliceProject(o.project, o.route ? { routes: [o.route] } : {});
      if (o.json) process.stdout.write(JSON.stringify(slices, null, 2) + "\n");
      else for (const s of slices) process.stdout.write(`${s.user}\n${s.trimmed ? "(trimmed to fit)\n" : ""}\n`);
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
