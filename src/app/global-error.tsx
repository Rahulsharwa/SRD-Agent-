"use client";

/**
 * The last resort: the root layout itself failed, so there is no theme, font
 * or sidebar to lean on. Plain, readable in light and dark, with Try again.
 */
export default function GlobalError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <html lang="en">
      <body style={{ margin: 0, minHeight: "100vh", display: "grid", placeItems: "center", fontFamily: "system-ui, sans-serif", colorScheme: "light dark", background: "Canvas", color: "CanvasText" }}>
        <main role="alert" style={{ maxWidth: 420, padding: 24 }}>
          <h1 style={{ fontSize: 20, margin: "0 0 8px" }}>AgentSDR didn&apos;t load</h1>
          <p style={{ margin: "0 0 16px", lineHeight: 1.5, opacity: 0.8 }}>
            Something went wrong before the app could start. Try again; if it keeps happening, send us the reference below.
          </p>
          {error.digest && <p style={{ margin: "0 0 16px", fontSize: 13, opacity: 0.7 }}>Reference: {error.digest}</p>}
          <button type="button" onClick={reset} style={{ font: "inherit", fontSize: 14, padding: "10px 16px", borderRadius: 8, border: 0, background: "#335cff", color: "#fff", cursor: "pointer" }}>
            Try again
          </button>
        </main>
      </body>
    </html>
  );
}
