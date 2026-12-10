import { PrismaNeon } from "@prisma/adapter-neon";
import { PrismaClient } from "@/app/generated/prisma/client";

// Runtime uses the pooled Neon URL. The unpooled URL is for the Prisma CLI only (prisma.config.ts).
const connectionString = process.env.DATABASE_URL;

if (!connectionString) {
  throw new Error("DATABASE_URL (the pooled Neon URL) is not set.");
}

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({ adapter: new PrismaNeon({ connectionString }) });

// In development, hot reload re-runs this module. Reuse the client instead of opening a new one each time.
if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = prisma;
}
