import type { ProxyMetrics, ProxyMode } from "./types.ts";
import type { MockProxy } from "./proxy/mock-proxy.ts";

/** How probes talk to the mock provider: in-process, or over HTTP (local port or a hosted demo). */
export interface ProxyControl {
  label: string;
  reset(): Promise<void>;
  metrics(): Promise<ProxyMetrics>;
  setMode(mode: Partial<ProxyMode>): Promise<void>;
}

export function localControl(proxy: MockProxy): ProxyControl {
  return {
    label: proxy.baseUrl,
    reset: async () => proxy.reset(),
    metrics: async () => proxy.metrics(),
    setMode: async (m) => {
      proxy.setMode(m);
    },
  };
}

/**
 * base = http://127.0.0.1:4100/__preflight or https://demo.example/api/preflight-control.
 * A hosted demo's control route needs its secret: `token`, else PREFLIGHT_CONTROL_TOKEN.
 */
export function remoteControl(base: string, token = process.env.PREFLIGHT_CONTROL_TOKEN): ProxyControl {
  const root = base.replace(/\/$/, "");
  const call = async (action: string, body?: object) => {
    const res = await fetch(`${root}/${action}`, {
      method: body ? "POST" : "GET",
      headers: { "content-type": "application/json", ...(token ? { "x-preflight-control-token": token } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 403) throw new Error(`mock provider control at ${root} refused the token: set PREFLIGHT_CONTROL_TOKEN to the demo's PREFLIGHT_CONTROL_SECRET`);
    if (res.status === 404 && !root.includes("/__preflight")) throw new Error(`mock provider control at ${root} is switched off (HTTP 404): the demo needs PREFLIGHT_DEMO=1 and PREFLIGHT_CONTROL_SECRET, and you need PREFLIGHT_CONTROL_TOKEN`);
    if (!res.ok) throw new Error(`mock provider control "${action}" answered HTTP ${res.status} at ${root}`);
    return res.json();
  };
  return {
    label: root,
    reset: async () => {
      await call("reset", {});
    },
    metrics: async () => (await call("metrics")) as ProxyMetrics,
    setMode: async (m) => {
      await call("mode", m);
    },
  };
}

export async function controlReachable(c: ProxyControl): Promise<boolean> {
  try {
    await c.metrics();
    return true;
  } catch {
    return false;
  }
}
