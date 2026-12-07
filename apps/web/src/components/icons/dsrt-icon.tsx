import type { ReactNode } from "react";

export type DsrtIconName = "plus" | "work" | "war" | "key" | "menu" | "send" | "close"
  | "info" | "activity" | "verified" | "usage" | "details" | "document" | "receipt" | "history" | "collapse" | "copy" | "download";

const paths: Record<DsrtIconName, ReactNode> = {
  plus: <path d="M12 5v14M5 12h14" />,
  work: <><path d="M4 7.5h16v12H4z" /><path d="M9 7.5V5h6v2.5M4 11h16M10 11v2h4v-2" /></>,
  war: <><rect x="4" y="5" width="7" height="14" rx="1.5" /><rect x="13" y="5" width="7" height="14" rx="1.5" /><path d="M7 9h1M16 9h1" /></>,
  key: <><circle cx="8" cy="15" r="4" /><path d="m11 12 8-8 2 2-2 2 2 2-3 3-2-2-2 2" /></>,
  menu: <><path d="M4 7h16M4 12h16M4 17h16" /></>,
  send: <><path d="M12 19V5M6 11l6-6 6 6" /></>,
  close: <><path d="m6 6 12 12M18 6 6 18" /></>,
  info: <><circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 8h.01" /></>,
  activity: <path d="M3 12h4l2.2-6 4.6 12 2.2-6H21" />,
  verified: <><circle cx="12" cy="12" r="9" /><path d="m8 12 2.5 2.5L16 9" /></>,
  usage: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>,
  details: <><path d="M5 7h14M5 12h14M5 17h8" /></>,
  document: <><path d="M7 3.5h7l4 4V20.5H7z" /><path d="M14 3.5v4h4M10 12h5M10 16h5" /></>,
  receipt: <><path d="M6 3.5v17l2.5-1.5 3.5 1.5 3.5-1.5 2.5 1.5v-17z" /><path d="M9 8h6M9 12h6M9 16h3" /></>,
  history: <><path d="M3.5 12a8.5 8.5 0 1 0 2.49-6.01L3.5 8.5" /><path d="M3.5 4.5v4h4M12 7v5l3 2" /></>,
  collapse: <><rect x="3.5" y="4.5" width="17" height="15" rx="1.5" /><path d="M9 4.5v15M15 9l-3 3 3 3" /></>,
  copy: <><rect x="8" y="8" width="12" height="12" rx="2" /><path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3" /></>,
  download: <><path d="M12 3.5v11M8 10.5l4 4 4-4" /><path d="M5 15.5v4h14v-4" /></>,
};

export function DsrtIcon({ name, size = 18, className }: { name: DsrtIconName; size?: 16 | 18 | 20; className?: string }) {
  return <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none"
    stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"
    aria-hidden="true" focusable="false">{paths[name]}</svg>;
}
