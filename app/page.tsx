import { StepIndicator } from "@/components/step-indicator";

// Placeholder. U4 replaces this page with the agreement upload screen
// (docs/LLD-ui.md section 5).
export default function Home() {
  return (
    <>
      <StepIndicator current={1} />
      <h1 className="mt-8 text-3xl">Upload an agreement</h1>
      <p className="mt-4 text-ink-muted">Upload screen coming next</p>
    </>
  );
}
