import { AgreementUpload } from "@/components/agreements/agreement-upload";
import { StepIndicator } from "@/components/step-indicator";

// Screen 1, upload an agreement (docs/LLD-ui.md section 5). A thin server
// component: it fetches nothing and renders the client upload form.
export default function UploadPage() {
  return (
    <>
      <StepIndicator current={1} />
      <h1 className="mt-8 text-3xl">Upload an agreement</h1>
      <div className="mt-6">
        <AgreementUpload />
      </div>
    </>
  );
}
