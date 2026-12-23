#!/usr/bin/env -S npx tsx
// Preflight CLI. Phase 0 ships `proxy` only; check / fix / scan arrive in phases 1–3.
import { Command } from "commander";
import { startMockProxy } from "@preflight/core";

const program = new Command();
program.name("preflight").description("Crash-test your AI app's bill before you ship.").version("0.1.0");

program
  .command("proxy")
  .description("Run the metering mock AI provider on its own")
  .option("-p, --port <port>", "port", "4100")
  .action(async (opts: { port: string }) => {
    const proxy = await startMockProxy({ port: Number(opts.port) });
    console.log(`mock provider on ${proxy.baseUrl}`);
    console.log(`OPENAI_BASE_URL=${proxy.openAiBaseUrl} OPENAI_API_KEY=preflight-mock-key`);
  });

for (const name of ["check", "fix", "scan"]) {
  program
    .command(name)
    .description(`(coming in the next build phase)`)
    .action(() => {
      console.error(`preflight ${name} is not built yet. See the implementation plan, section 12.`);
      process.exit(2);
    });
}

await program.parseAsync();
