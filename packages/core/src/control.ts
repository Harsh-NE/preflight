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

/** base = http://127.0.0.1:4100/__preflight or https://demo.example/api/preflight-control */
export function remoteControl(base: string): ProxyControl {
  const root = base.replace(/\/$/, "");
  const call = async (action: string, body?: object) => {
    const res = await fetch(`${root}/${action}`, {
      method: body ? "POST" : "GET",
      headers: { "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10_000),
    });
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
