import type { ReactNode } from "react"
import Link from "next/link"

import { SimulatedBadge } from "@/components/ui/simulated-badge"

// One shell for every page: skip link, top bar and the single centred <main>.
// Rules: docs/LLD-ui.md section 2. Pages add no background or outer container.
function AppShell({ children }: { children: ReactNode }) {
  return (
    <>
      {/* Fixed while focused, above the sticky top bar, so it shows wherever
          the page is scrolled and its focus outline is never covered. */}
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-20 focus:border focus:border-rule focus:bg-background focus:px-3 focus:py-2"
      >
        Skip to main content
      </a>
      {/* Sticky, so the bar never scrolls away. <html> has scroll-pt-16 (app/layout.tsx)
          so focused elements are not scrolled under it. */}
      <header className="sticky top-0 z-10 border-b border-rule bg-background">
        <div className="mx-auto flex w-full max-w-[96rem] items-center justify-between gap-4 px-4 py-3 sm:px-6 lg:px-10">
          <Link href="/" prefetch={false} className="font-serif text-xl font-semibold tracking-tight">
            ArriveWhole
          </Link>
          <SimulatedBadge />
        </div>
      </header>
      <main id="main" className="mx-auto w-full max-w-[96rem] flex-1 px-4 py-8 sm:px-6 lg:px-10">
        {children}
      </main>
    </>
  )
}

export { AppShell }
