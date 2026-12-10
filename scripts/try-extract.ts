// Manual check of agreement extraction against the real OpenAI API.
// Run (needs OPENAI_API_KEY in .env):
//   node --env-file=.env scripts/try-extract.ts <path-to-agreement.pdf-or-.txt>
// Relative imports with .ts extensions, not the @/ alias: Node runs this file
// directly with its built-in type stripping.
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { extractAgreementTerms } from "../modules/agreements/extract-agreement.ts";

async function main(): Promise<void> {
  const path = process.argv[2];
  if (!path) {
    console.error(
      "Usage: node --env-file=.env scripts/try-extract.ts <path-to-agreement.pdf-or-.txt>",
    );
    process.exitCode = 1;
    return;
  }

  const file = await readFile(path);
  const result =
    extname(path).toLowerCase() === ".pdf"
      ? await extractAgreementTerms({ kind: "pdf", bytes: file })
      : await extractAgreementTerms({ kind: "text", text: file.toString("utf8") });

  console.log(JSON.stringify(result, null, 2));
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
