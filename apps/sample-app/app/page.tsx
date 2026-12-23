"use client";

import { useRef, useState } from "react";
import { clientConfig } from "@/lib/client-config";

export default function Home() {
  const [question, setQuestion] = useState("Explain recursion with an example.");
  const [answer, setAnswer] = useState("");
  const [busy, setBusy] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  async function ask() {
    setAnswer("");
    setBusy(true);
    const ac = new AbortController();
    abortRef.current = ac;
    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messages: [{ role: "user", content: question }] }),
        signal: ac.signal,
      });
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        setAnswer((a) => a + dec.decode(value));
      }
    } catch {
      // stopped by the user
    } finally {
      setBusy(false);
    }
  }

  return (
    <main style={{ maxWidth: 720, margin: "48px auto", padding: "0 24px" }}>
      <h1 style={{ marginBottom: 4 }}>{clientConfig.appName}</h1>
      <p style={{ marginTop: 0, color: "#4A5568" }}>
        An AI study assistant built with deliberate cost bugs, as a target for Preflight. Not a real product.
      </p>
      <textarea
        value={question}
        onChange={(e) => setQuestion(e.target.value)}
        rows={3}
        style={{ width: "100%", fontSize: 16, padding: 12, boxSizing: "border-box" }}
      />
      <div style={{ display: "flex", gap: 8, margin: "12px 0" }}>
        <button onClick={ask} disabled={busy} style={{ padding: "8px 16px", fontSize: 16 }}>
          Ask
        </button>
        <button onClick={() => abortRef.current?.abort()} disabled={!busy} style={{ padding: "8px 16px", fontSize: 16 }}>
          Stop
        </button>
      </div>
      <pre style={{ whiteSpace: "pre-wrap", background: "#fff", padding: 16, borderRadius: 8, minHeight: 120 }}>{answer}</pre>
    </main>
  );
}
