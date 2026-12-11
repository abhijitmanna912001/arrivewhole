import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "cn"
import { CheckIcon } from "lucide-react"
import { Slot } from "radix-ui"

// Ledger "stamp": small, uppercase, mono, 1.5px outline in the status colour,
// transparent fill so the text is always readable on paper or highlight rows.
// No rotation. Rules: docs/DESIGN.md.
const stamp =
  "h-auto rounded-md border-[1.5px] bg-transparent px-1.5 py-0.5 font-mono text-[0.6875rem] leading-4 font-semibold tracking-wider uppercase"

const badgeVariants = cva(
  "group/badge inline-flex h-5 w-fit shrink-0 items-center justify-center gap-1 overflow-hidden rounded-4xl border border-transparent px-2 py-0.5 text-xs font-medium whitespace-nowrap transition-all focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 aria-invalid:border-destructive [&>svg]:pointer-events-none [&>svg]:size-3!",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground [a]:hover:bg-primary/80",
        secondary:
          "bg-secondary text-secondary-foreground [a]:hover:bg-secondary/80",
        destructive:
          "bg-destructive/10 text-destructive [a]:hover:bg-destructive/20",
        outline:
          "border-border text-foreground [a]:hover:bg-muted [a]:hover:text-muted-foreground",
        ghost:
          "hover:bg-muted hover:text-muted-foreground",
        link: "text-primary underline-offset-4 hover:underline",
        // Rated result stamps
        full: cn(stamp, "border-success text-success"),
        reduced: cn(stamp, "border-warning text-warning"),
        review: cn(stamp, "border-danger text-danger"),
        // Provenance stamps
        manual: cn(stamp, "border-brass text-brass-ink"),
        verified: cn(stamp, "border-success text-success"),
        // Same colour as REDUCED; the text "Unclear" tells them apart.
        unclear: cn(stamp, "border-warning text-warning"),
        simulated: cn(stamp, "border-ink-muted text-ink-muted"),
      },
    },
    defaultVariants: {
      variant: "default",
    },
  }
)

function Badge({
  className,
  variant = "default",
  asChild = false,
  children,
  ...props
}: React.ComponentProps<"span"> &
  VariantProps<typeof badgeVariants> & { asChild?: boolean }) {
  const shared = {
    "data-slot": "badge",
    "data-variant": variant,
    className: cn(badgeVariants({ variant }), className),
    ...props,
  }

  // Slot needs exactly one child, so asChild never gets the extra icon.
  if (asChild) {
    return <Slot.Root {...shared}>{children}</Slot.Root>
  }

  return (
    <span {...shared}>
      {variant === "verified" ? (
        <CheckIcon aria-hidden="true" data-icon="inline-start" />
      ) : null}
      {children}
    </span>
  )
}

export { Badge, badgeVariants }
