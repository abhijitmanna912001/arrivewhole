import { AgreementReview } from "@/components/agreements/agreement-review";
import { StepIndicator } from "@/components/step-indicator";

// Screen 2, review and approve the agreement (docs/LLD-ui.md section 6). A thin
// server component: it fetches nothing and passes the raw id to the client
// component, which loads the agreement. The API validates the id.
export default async function AgreementPage(props: PageProps<"/agreements/[id]">) {
  const { id } = await props.params;
  return (
    <>
      <StepIndicator current={2} />
      <h1 className="mt-8 text-3xl">Review the agreement</h1>
      <div className="mt-6">
        {/* key: a different agreement id starts with fresh state */}
        <AgreementReview key={id} agreementId={id} />
      </div>
    </>
  );
}
