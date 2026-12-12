import { BillingPanel } from "@/components/billing/billing-panel"
import { ShipmentView } from "@/components/shipments/shipment-view"

// Screen 3: evidence, results, and the Billing slot (docs/LLD-ui.md section 7).
// This server component fetches nothing. Garvit can replace only billingSlot
// with <BillingPanel shipmentId={id} /> and add that component's import.
export default async function ShipmentPage(props: PageProps<"/shipments/[id]">) {
  const { id } = await props.params

  return (
    <ShipmentView
      key={id}
      shipmentId={id}
      billingSlot={<BillingPanel shipmentId={id} />}
    />
  )
}
