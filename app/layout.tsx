import type { Metadata } from "next";
import { Fraunces, Geist, Geist_Mono } from "next/font/google";
import { AppShell } from "@/components/app-shell";
import "./globals.css";

// All three are variable fonts, so no weight list is needed.
// Fraunces: headings and quoted agreement clauses.
const fraunces = Fraunces({
  variable: "--font-fraunces",
  subsets: ["latin"],
});
// Geist: labels and UI text.
const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});
// Geist Mono: carton ids, numbers and money.
const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "ArriveWhole",
  description:
    "Evidence-backed invoices from an approved agreement and carton handling readings.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html
      lang="en"
      className={`${fraunces.variable} ${geistSans.variable} ${geistMono.variable} h-full scroll-pt-16 bg-background antialiased`}
    >
      <body className="min-h-full flex flex-col bg-background text-foreground font-sans">
        <AppShell>{children}</AppShell>
      </body>
    </html>
  );
}
