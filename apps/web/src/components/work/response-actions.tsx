"use client";

import { useState } from "react";
import { DsrtIcon } from "@/components/icons/dsrt-icon";
import styles from "./work-progress.module.css";

export function ResponseActions({ text, fileName = "noitra-response" }: { text: string; fileName?: string }) {
  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "unavailable" | "downloaded" | "download-unavailable">("idle");

  async function copyResponse() {
    try {
      if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
      await navigator.clipboard.writeText(text);
      setCopyStatus("copied");
    } catch {
      setCopyStatus("unavailable");
    }
  }

  function downloadResponse() {
    let objectUrl: string | null = null;
    try {
      const blob = new Blob([text], { type: "text/markdown;charset=utf-8" });
      objectUrl = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = objectUrl;
      const safeName = fileName.trim().replace(/[^A-Za-z0-9._-]+/gu, "-").replace(/^[.-]+|[.-]+$/gu, "").slice(0, 80);
      link.download = `${safeName || "noitra-response"}.md`;
      link.hidden = true;
      document.body.append(link);
      link.click();
      link.remove();
      setCopyStatus("downloaded");
    } catch {
      setCopyStatus("download-unavailable");
    } finally {
      if (objectUrl) window.setTimeout(() => URL.revokeObjectURL(objectUrl!), 1_000);
    }
  }

  return <div className={styles.responseActions}>
    <button className={styles.responseAction} type="button" onClick={() => void copyResponse()}>
      <DsrtIcon name="copy" size={16} /> Copy
    </button>
    <button className={styles.responseAction} type="button" onClick={downloadResponse}>
      <DsrtIcon name="download" size={16} /> Export Markdown
    </button>
    <span className={styles.copyStatus} role="status" aria-live="polite">
      {copyStatus === "copied" ? "Copied response" : copyStatus === "unavailable" ? "Clipboard unavailable; select the response to copy it" : copyStatus === "downloaded" ? "Markdown export started" : copyStatus === "download-unavailable" ? "Markdown export unavailable in this browser" : ""}
    </span>
  </div>;
}
