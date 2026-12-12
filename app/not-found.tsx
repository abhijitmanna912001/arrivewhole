import type { Metadata } from "next";
import Link from "next/link";

// The root not-found page: shown for every unmatched URL and for notFound().
// It renders inside the root layout, so it gets the paper background and the
// top bar, instead of Next.js's default page that follows the OS dark mode.
export const metadata: Metadata = {
  title: "Page not found · ArriveWhole",
};

export default function NotFound() {
  return (
    <>
      <h1 className="text-3xl">Page not found</h1>
      <p className="mt-4 max-w-prose">There is no page at this address.</p>
      <p className="mt-6">
        <Link href="/" className="underline underline-offset-4">
          Back to the start
        </Link>
      </p>
    </>
  );
}
