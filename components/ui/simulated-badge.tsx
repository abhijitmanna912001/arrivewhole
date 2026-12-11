import * as React from "react"

import { Badge } from "@/components/ui/badge"

// AGENTS.md: simulated data (synthetic customers, generated logs) must be
// labelled as simulated in the UI. Put this next to anything simulated.
// The text is fixed so every screen uses the same wording.
function SimulatedBadge(
  props: Omit<React.ComponentProps<typeof Badge>, "variant" | "asChild" | "children">
) {
  return (
    <Badge variant="simulated" {...props}>
      Simulated data
    </Badge>
  )
}

export { SimulatedBadge }
