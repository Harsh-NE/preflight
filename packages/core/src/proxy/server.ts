// Run the metering mock provider on its own: `pnpm proxy`.
// Uses PREFLIGHT_PROXY_PORT (default 4100), never PORT, which belongs to the app on hosts like Deployxa.
import { startMockProxy } from "./mock-proxy.ts";

const port = Number(process.env.PREFLIGHT_PROXY_PORT ?? 4100);
const host = process.env.PREFLIGHT_PROXY_HOST ?? "127.0.0.1";

const proxy = await startMockProxy({ port, host });
console.log(`[preflight] mock provider listening on ${proxy.baseUrl}`);
console.log(`[preflight] point your app at it: OPENAI_BASE_URL=${proxy.openAiBaseUrl} OPENAI_API_KEY=preflight-mock-key`);

const stop = async () => {
  await proxy.close();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
