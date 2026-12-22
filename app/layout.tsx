import type { Metadata, Viewport } from "next";
import "bootstrap/dist/css/bootstrap.min.css";
import "./globals.css";
import PwaRegister from "@/components/PwaRegister";
import ErrorBoundary from "@/components/ErrorBoundary";

export const metadata: Metadata = {
  title: "JusTalk (Beta) — Free translated calls",
  description:
    "Beta. Two people, two languages, one call. Speak Hindi, Telugu, Gujarati or English — each of you hears the other in your own language. Free, no account.",
  manifest: "/manifest.webmanifest",
  appleWebApp: {
    capable: true,
    statusBarStyle: "default",
    title: "JusTalk",
  },
  formatDetection: { telephone: false },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
  viewportFit: "cover",
  themeColor: "#198754",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <head>
        <link rel="apple-touch-icon" href="/icons/apple-touch-icon.png" />
        <link rel="icon" type="image/png" sizes="192x192" href="/icons/icon-192.png" />
      </head>
      <body>
        <PwaRegister />
        <ErrorBoundary>{children}</ErrorBoundary>
        <div className="jt-beta-badge" aria-label="Beta version">Beta</div>
      </body>
    </html>
  );
}
