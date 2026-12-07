"use client";

import { useState } from "react";
import Image from "next/image";

export function BrandLogo({ className = "", size = "small" }: { className?: string; size?: "small" | "large" }) {
  const [available, setAvailable] = useState(true);
  return available
    ? <Image className={`${className} brand-logo ${size}`} src="/assets/brand/dsrt-logo.png" alt="DSRT AI" width={size === "large" ? 56 : 28} height={size === "large" ? 56 : 28} unoptimized onError={() => setAvailable(false)} />
    : <span className={`${className} brand-wordmark ${size}`} aria-label="DSRT AI">DSRT</span>;
}
