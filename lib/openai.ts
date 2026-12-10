// The only file that imports the "openai" package (AGENTS.md: OpenAI is called
// from one adapter file only). Other code passes plain data and a Zod schema.
import OpenAI from "openai";
import { zodTextFormat } from "openai/helpers/zod";
import type { ResponseInputContent } from "openai/resources/responses/responses";
import type { z } from "zod";

export type ModelInputPart =
  | { type: "text"; text: string }
  // fileData is a complete data URL: "data:application/pdf;base64,<payload>".
  | { type: "pdf"; filename: string; fileData: string };

const PDF_DATA_URL_PREFIX = "data:application/pdf;base64,";

export type ReasoningEffort = "none" | "low" | "medium" | "high";

export type ParseStructuredRequest<TSchema extends z.ZodType> = {
  model: string;
  instructions: string;
  input: readonly ModelInputPart[];
  schema: TSchema;
  schemaName: string;
  reasoningEffort?: ReasoningEffort;
};

let client: OpenAI | undefined;

// Created on first use, not at import time, so `next build` and tests do not
// need a key. A missing key fails here with a clear message.
function getClient(): OpenAI {
  if (client) return client;
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error(
      "OPENAI_API_KEY is not set. Copy .env.example to .env and set it (server only).",
    );
  }
  client = new OpenAI({ apiKey });
  return client;
}

function toContent(part: ModelInputPart): ResponseInputContent {
  if (part.type === "text") {
    return { type: "input_text", text: part.text };
  }
  // Last check before the network call: never send an empty or malformed PDF.
  if (
    !part.fileData.startsWith(PDF_DATA_URL_PREFIX) ||
    part.fileData.length === PDF_DATA_URL_PREFIX.length
  ) {
    throw new Error(
      `PDF file_data must be a "${PDF_DATA_URL_PREFIX}" URL with a non-empty payload, so the request was not sent.`,
    );
  }
  return {
    type: "input_file",
    filename: part.filename,
    file_data: part.fileData,
  };
}

/**
 * Calls the Responses API with Structured Outputs and returns the parsed,
 * Zod-validated result. Throws when the model refuses, the response is
 * incomplete, or nothing could be parsed. The response is not stored.
 */
export async function parseStructured<TSchema extends z.ZodType>(
  request: ParseStructuredRequest<TSchema>,
): Promise<z.output<TSchema>> {
  // Built (and guarded) before the client exists, so bad input fails first.
  const content = request.input.map(toContent);
  const response = await getClient().responses.parse({
    model: request.model,
    instructions: request.instructions,
    input: [{ role: "user", content }],
    text: { format: zodTextFormat(request.schema, request.schemaName) },
    ...(request.reasoningEffort
      ? { reasoning: { effort: request.reasoningEffort } }
      : {}),
    store: false,
  });

  if (response.status === "incomplete") {
    throw new Error(
      `OpenAI response incomplete: ${response.incomplete_details?.reason ?? "unknown reason"}`,
    );
  }
  if (response.output_parsed === null || response.output_parsed === undefined) {
    throw new Error("OpenAI returned no parsable output (possible refusal).");
  }
  return response.output_parsed as z.output<TSchema>;
}
