import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import "../client/style.css";

export const metadata: Metadata = {
  title: "Nonchalant",
  description: "Your workspace for provider credentials and caption generation.",
};

export const viewport: Viewport = { themeColor: "#142a32" };

export default function RootLayout({ children }: { children: ReactNode }) {
  return <html lang="en"><body>{children}</body></html>;
}
