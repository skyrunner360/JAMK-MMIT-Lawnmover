import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';

const globalForPrisma = globalThis as unknown as { prisma: PrismaClient };

export const db =
	globalForPrisma.prisma ??
	(import.meta.env.MODE === 'cloudflare'
		? new PrismaClient({
				adapter: new PrismaPg({
					connectionString: process.env.DATABASE_URL,
					// Worker sockets belong to the request that opened them.
					maxUses: 1
				})
			})
		: new PrismaClient());

if (process.env.NODE_ENV !== 'production') globalForPrisma.prisma = db;
