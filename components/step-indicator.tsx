import { CheckIcon } from "lucide-react"
import { cn } from "cn"

// The five steps of the flow. Rules: docs/LLD-ui.md section 3.
// No "use client" and no hooks, so server pages and client components can both render it.
const STEPS = [
  { number: 1, label: "Agreement" },
  { number: 2, label: "Approve" },
  { number: 3, label: "Evidence" },
  { number: 4, label: "Results" },
  { number: 5, label: "Billing" },
] as const

// State is never shown by colour alone: completed steps get a check icon and
// hidden text, the current step gets semibold text, a brass rule and aria-current.
// allCompleted marks every step complete and none current: the shipment page
// passes it only when the stored shipment status is PAID.
function StepIndicator({
  current,
  allCompleted = false,
}: {
  current: 1 | 2 | 3 | 4 | 5
  allCompleted?: boolean
}) {
  return (
    <nav aria-label="Progress">
      {/* items-start keeps the text aligned although only the current step has a bottom rule */}
      <ol className="flex flex-wrap items-start gap-x-6 gap-y-2 text-sm sm:gap-x-10">
        {STEPS.map((step) => {
          const isCurrent = !allCompleted && step.number === current
          const isCompleted = allCompleted || step.number < current

          return (
            <li
              key={step.number}
              aria-current={isCurrent ? "step" : undefined}
              className={cn(
                "inline-flex items-center gap-2 whitespace-nowrap",
                isCurrent && "border-b-2 border-brass pb-0.5 font-semibold text-ink",
                isCompleted && "text-ink",
                !isCurrent && !isCompleted && "text-ink-muted"
              )}
            >
              {isCompleted ? (
                <CheckIcon aria-hidden="true" className="size-4 shrink-0" />
              ) : null}
              <span className="font-mono tabular-nums">{step.number}</span>
              <span>{step.label}</span>
              {isCompleted ? <span className="sr-only">completed</span> : null}
            </li>
          )
        })}
      </ol>
    </nav>
  )
}

export { StepIndicator }
