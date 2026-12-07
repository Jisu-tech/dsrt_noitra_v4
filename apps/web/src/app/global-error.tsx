"use client";

export default function GlobalError({ reset }: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <html lang="en">
      <body style={{
        margin: 0,
        minHeight: "100vh",
        display: "grid",
        placeItems: "center",
        background: "#090a0b",
        color: "#f4f4f5",
        fontFamily: "Arial, Helvetica, sans-serif",
      }}>
        <main role="alert" style={{
          width: "min(440px, calc(100vw - 40px))",
          boxSizing: "border-box",
          padding: 32,
          border: "1px solid #303236",
          borderRadius: 18,
          background: "#17181a",
        }}>
          <p style={{ color: "#a8b1bd", fontSize: 12, fontWeight: 700, letterSpacing: ".14em" }}>
            DSRT AI · NOITRA N4
          </p>
          <h1 style={{ margin: "22px 0 10px", fontSize: 28, lineHeight: 1.2 }}>
            This page could not load
          </h1>
          <p style={{ color: "#a7a8ad", lineHeight: 1.6 }}>
            Your work is safe. Try loading the page again.
          </p>
          <button type="button" onClick={reset} style={{
            marginTop: 12,
            padding: "11px 16px",
            border: 0,
            borderRadius: 10,
            background: "#f4f4f5",
            color: "#111214",
            fontWeight: 700,
            cursor: "pointer",
          }}>
            Try again
          </button>
        </main>
      </body>
    </html>
  );
}
