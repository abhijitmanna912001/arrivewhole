// Zod schemas for the evidence routes.
import { z } from "zod";

/** The [id] route segment. Every id is a uuid (docs/ARCHITECTURE.md). */
export const ShipmentIdSchema = z.uuid();
