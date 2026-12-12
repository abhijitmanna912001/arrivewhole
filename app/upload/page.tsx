import { AgreementUpload } from "@/components/agreements/agreement-upload";
import { StepIndicator } from "@/components/step-indicator";

// Screen 1, upload an agreement (docs/LLD-ui.md section 5). A thin server
// component: it fetches nothing and renders the client upload form, with
// static guidance on what the upload does and what follows it.
const NEXT_STEPS = [
  {
    title: "AI reads the agreement",
    text: "It looks for the currency, the full and reduced rate per carton, the shock limit and the tilt rule, and quotes the clause each one came from. This can take up to a minute.",
  },
  {
    title: "You review every term",
    text: "Terms that were found are shown with their clause. Unclear terms wait for your value and a supporting sentence from the agreement.",
  },
  {
    title: "You approve",
    text: "Nothing is approved automatically, and nothing is billed at this step. Approval creates the shipment, where you upload the logger readings.",
  },
] as const;

export default function UploadPage() {
  return (
    <>
      <StepIndicator current={1} />
      <h1 className="mt-8 text-3xl">Upload an agreement</h1>
      <p className="mt-3 max-w-prose text-ink-muted">
        Start with the agreement between the exporter and the overseas buyer. Its per-carton rates
        and handling conditions decide how each carton is billed later.
      </p>

      <div className="mt-8 grid gap-10 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <AgreementUpload />

        <section aria-labelledby="upload-next-heading" className="flex flex-col gap-4">
          <h2 id="upload-next-heading" className="rule-double text-xl">
            What happens next
          </h2>
          <ol className="flex flex-col gap-4">
            {NEXT_STEPS.map((step, index) => (
              <li key={step.title} className="flex gap-3">
                <span aria-hidden="true" className="font-mono text-brass-ink tabular-nums">
                  {index + 1}
                </span>
                <div className="flex flex-col gap-1">
                  <p className="font-medium">{step.title}</p>
                  <p className="text-sm text-ink-muted">{step.text}</p>
                </div>
              </li>
            ))}
          </ol>
          <p className="border-t border-rule pt-4 text-sm text-ink-muted">
            Use synthetic agreements only. Sample agreements are in the repository&apos;s{" "}
            <span className="font-mono">samples/</span> folder.
          </p>
        </section>
      </div>
    </>
  );
}
