# Design: "ledger"

An invoice-ledger look: warm paper, ink text, one brass accent. Flat, thin rules, no shadows, no gradients.
Light theme only. Source of truth for values: `app/globals.css`.

## Colour tokens

Raw palette variables (`:root` in `app/globals.css`) and the Tailwind utilities they produce
(`text-*`, `bg-*`, `border-*`).

| Variable | Hex | Utility | Use |
|---|---|---|---|
| `--paper` | `#F6F1E7` | `paper` | Page, card and popover background |
| `--ink` | `#1F1B16` | `ink` | Body text, primary buttons, focus rings |
| `--ink-muted` | `#5C5346` | `ink-muted` | Secondary text, placeholders, "Simulated data" stamp |
| `--rule` | `#D9CFBC` | `rule` | Table and card rules, separators, skeletons. Decorative only |
| `--rule-input` | `#857A69` | (via `input`) | Input, textarea and checkbox outlines |
| `--brass` | `#B8893B` | `brass` | Outlines, rules and the double rule only. Never text, never focus rings |
| `--brass-ink` | `#7A5E27` | `brass-ink` | Accent text on paper ("Entered by a person") |
| `--highlight` | `#F1E3C4` | `highlight` | Background of rows that need review |
| `--success` | `#2F6B3A` | `success` | FULL, Verified |
| `--warning` | `#8F5500` | `warning` | REDUCED |
| `--danger` | `#9B2C2C` | `danger` | REVIEW, errors (also `destructive`) |
| `--tint` | mix of rule 45% + paper | (via `secondary`, `accent`) | Neutral hover and secondary fill |

### shadcn token mapping

| shadcn token | Maps to |
|---|---|
| `background`, `card`, `popover` | paper |
| `foreground`, `*-foreground` on paper | ink |
| `primary` / `primary-foreground` | ink / paper |
| `secondary`, `accent` | tint, with ink text |
| `muted` / `muted-foreground` | rule / ink-muted |
| `destructive` | danger |
| `border` | rule |
| `input` | rule-input |
| `ring` | ink |
| `chart-1..5`, `sidebar-*` | palette values (not used yet) |

### Contrast (WCAG 2.x)

Text needs 4.5:1 (AA, normal size). Control outlines and focus indicators need 3:1.

| Foreground | On paper | On highlight |
|---|---|---|
| ink | 15.21 | 13.47 |
| ink-muted | 6.71 | 5.94 |
| brass-ink | 5.39 | 4.78 |
| success | 5.68 | 5.03 |
| warning | 5.38 | 4.77 |
| danger | 6.69 | 5.92 |
| rule-input (outline) | 3.74 | 3.31 |
| brass (decorative) | 2.79 | 2.47 |
| rule (decorative) | 1.37 | 1.21 |

Other pairs used by components: paper on ink 15.21, ink on tint 13.28, ink-muted on tint 5.86,
ink-muted on rule 4.89.

Never put brass or rule colours on text. Every status stamp passes AA on both paper and highlight rows.

## Fonts

Loaded with `next/font/google` in `app/layout.tsx`. All three are variable fonts.

| Font | CSS variable | Tailwind | Use |
|---|---|---|---|
| Fraunces (serif) | `--font-fraunces` | `font-serif`, `font-heading` | Headings (`h1` to `h4`, `CardTitle`) and quoted agreement clauses (`blockquote`, `q`) |
| Geist | `--font-geist-sans` | `font-sans` (default) | Labels and UI text |
| Geist Mono | `--font-geist-mono` | `font-mono` | Carton ids, numbers, money, stamps |

Numbers always use `tabular-nums` so columns line up. `Table` sets `tabular-nums` for its whole body.

## Shape and rules

- Corner radius is 6px everywhere: every `rounded-*` size token maps to `--radius`. `rounded-full` is unchanged.
  The one exception is the 16px checkbox, which keeps 4px so it doesn't look round.
- Borders are 1px. Cards use a 1px rule border.
- No shadows: every `shadow-*`, `inset-shadow-*`, `drop-shadow-*` and `text-shadow-*` utility is removed in the theme.
- No gradients.
- Section headings get the double rule: add `rule-double` to the heading. It draws a 2px brass line, a 2px gap
  and a 1px brass line inside the element's own bottom padding, so don't combine it with `pb-*`.

```tsx
<h2 className="rule-double text-xl">Rated cartons</h2>
```

- Step indicator: the current step is shown by semibold text, a 2px brass rule under it and `aria-current="step"`, never by colour alone.

## Focus and keyboard

- Every focusable element shows a solid 2px ink outline with a 2px offset on `:focus-visible` (15.21:1 on paper).
  This is a global base style, and the shadcn components set the same outline explicitly.
- Outlines are used instead of box-shadow rings, so focus stays visible in Windows forced-colours mode.
- Invalid fields (`aria-invalid`) get a danger border. There is no glow.
- Skeletons stop pulsing when the user prefers reduced motion.

## Badges (stamps)

`Badge` from `@/components/ui/badge`. Stamp variants are small, uppercase, mono, semibold, with a 1.5px outline
in the status colour and a transparent fill, so the text is always readable on paper or highlight. No rotation.
Write labels in normal case; CSS uppercases them, and screen readers read the original text.

| Meaning | Variant | Outline / text |
|---|---|---|
| FULL | `full` | success / success |
| REDUCED | `reduced` | warning / warning |
| REVIEW | `review` | danger / danger |
| Entered by a person | `manual` | brass / brass-ink |
| Verified | `verified` | success / success, with a check icon added automatically |
| Unclear | `unclear` | warning / warning |
| Simulated data | `simulated` | ink-muted / ink-muted |

```tsx
<Badge variant="full">Full</Badge>
<Badge variant="reduced">Reduced</Badge>
<Badge variant="review">Review</Badge>
<Badge variant="manual">Entered by a person</Badge>
<Badge variant="verified">Verified</Badge>
```

Rules:

- The text always says the status. Never rely on colour alone, and never show a stamp without its text.
- A REVIEW carton is not billed. Put its row on the highlight background: `<TableRow className="bg-highlight">`.
- `verified` adds its own `CheckIcon`. Don't pass another icon. With `asChild` the icon is not added.

### Simulated data

AGENTS.md requires simulated data (synthetic customers, generated logs) to be labelled in the UI. Use the reusable
component next to anything simulated. Its text is fixed, so every screen uses the same wording:

```tsx
import { SimulatedBadge } from "@/components/ui/simulated-badge"

<SimulatedBadge />
```

## Money and numbers

- Money is stored as integer cents (AGENTS.md). Format it only at display time with `formatCents` from `@/lib/utils`.
- `formatCents(cents)` divides by 100 and formats as USD with
  `Intl.NumberFormat("en-US", { style: "currency", currency: "USD" })`:
  `123456` gives `$1,234.56`, `7` gives `$0.07`, `-500` gives `-$5.00`.
- It throws a `RangeError` for anything that isn't a safe integer (`NaN`, `Infinity`, `1.5`, values above
  `Number.MAX_SAFE_INTEGER`). A wrong-looking number is never shown as a plausible amount. Fix the caller instead.
- Show money, counts, shock readings and carton ids in `font-mono tabular-nums`. Right-align numeric table columns.

```tsx
<TableCell className="text-right font-mono tabular-nums">{formatCents(line.totalCents)}</TableCell>
```

## Components installed

shadcn/ui 4.24.1, Radix base, Nova preset, Lucide icons: button, card, badge, table, input, label, textarea,
alert, separator, skeleton, checkbox, plus the local `simulated-badge`. Edits made to the generated files:

- Focus: the translucent `ring-ring/50` was replaced with the solid ink outline described above.
- `aria-invalid` glow rings and all `dark:` classes were removed.
- Card uses a 1px rule `border` instead of `ring-1`.
- Badge has the stamp variants.
- Table has `tabular-nums`.
- Skeleton has `motion-reduce:animate-none`.

`shadcn` is a dev dependency: the app only needs it at build time for `@import "shadcn/tailwind.css"`.
Add components with `npm_config_ignore_scripts=true npx shadcn@4.24.1 add <name>`, then reapply the edits above.
