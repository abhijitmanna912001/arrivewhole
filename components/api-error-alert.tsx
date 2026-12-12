import type { Ref } from "react"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import type { AccessCode, FetchApiFailure } from "@/lib/fetch-api"

// One shared alert for failed API calls. Texts: docs/LLD-ui.md section 4
// (common messages) and section 10 (access problems).

type AlertText = { title: string; description: string }

// Chosen by code, never from the API's error text.
const ACCESS_DESCRIPTIONS: Record<AccessCode, string> = {
  AUTH_REQUIRED: "Sign in required. Reload the page to sign in again.",
  ORIGIN_REJECTED: "Request blocked.",
  AUTH_NOT_CONFIGURED: "ArriveWhole is not available right now. Try again later.",
}

const SOMETHING_WENT_WRONG = "Something went wrong"

function commonText(failure: FetchApiFailure): AlertText {
  switch (failure.kind) {
    case "network":
      return {
        title: "Could not reach ArriveWhole",
        description: "Check your connection and try again.",
      }
    case "access":
      return { title: "Access problem", description: ACCESS_DESCRIPTIONS[failure.code] }
    case "error": {
      const httpText = `The server answered with HTTP ${failure.status}. Try again later.`
      if (failure.status === 500 && failure.message === "Internal error.") {
        return { title: SOMETHING_WENT_WRONG, description: "Internal error. Try again later." }
      }
      // 401, 403 or 503 without an access code (those are kind "access").
      if (failure.status === 401 || failure.status === 403 || failure.status === 503) {
        return { title: SOMETHING_WENT_WRONG, description: failure.message ?? httpText }
      }
      return { title: SOMETHING_WENT_WRONG, description: httpText }
    }
  }
}

type ApiErrorAlertProps = {
  failure: FetchApiFailure
  /**
   * The screen's title and description for an error its route documents.
   * Used for kind "error" only: network and access problems always show the
   * shared text. Null or absent falls back to the common text.
   */
  errorText?: AlertText | null
  ref?: Ref<HTMLDivElement>
}

// tabIndex -1 lets a screen move focus here after a failed submit
// (docs/LLD-ui.md section 11). Alert already has role="alert".
function ApiErrorAlert({ failure, errorText, ref }: ApiErrorAlertProps) {
  const { title, description } =
    failure.kind === "error" && errorText ? errorText : commonText(failure)

  return (
    <Alert ref={ref} variant="destructive" tabIndex={-1}>
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>{description}</AlertDescription>
    </Alert>
  )
}

export { ApiErrorAlert, type AlertText }
