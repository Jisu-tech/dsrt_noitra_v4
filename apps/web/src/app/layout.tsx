import type { Metadata } from "next";
import "./globals.css";
import "./work.css";

export const metadata: Metadata = {
  title: "Noitra — DSRT AI",
  description: "A clear workspace for thoughtful AI work.",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="en"><body>{children}</body></html>;
}
