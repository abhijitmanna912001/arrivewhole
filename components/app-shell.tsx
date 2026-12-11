import type { ReactNode } from "react"
import Link from "next/link"

import { SimulatedBadge } from "@/components/ui/simulated-badge"

// One shell for every page: skip link, top bar and the single centred <main>.
// Rules: docs/LLD-ui.md section 2. Pages add no background or outer container.
function AppShell({ children }: { children: ReactNode }) {
  return (
    <>
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:m-2 focus:self-start focus:px-3 focus:py-2"
      >
        Skip to main content
      </a>
      <header className="border-b border-rule">
        <div className="mx-auto flex w-full max-w-[96rem] items-center justify-between gap-4 px-4 py-3 sm:px-6 lg:px-10">
          <Link href="/" className="font-serif text-xl font-semibold tracking-tight">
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
