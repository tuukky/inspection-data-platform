// 다시 실행하면 현재 환경변수로 해시만 갱신하며 중복을 만들지 않는다.
import bcrypt from "bcryptjs";
import { createHash } from "node:crypto";
import pg from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../src/generated/prisma/client.js";

const TENANTS = [
  { id: "a0000000-0000-4000-8000-00000000000a", name: "Demo Tenant A", suffix: "A", device: "dev-a1", local: "a" },
  { id: "b0000000-0000-4000-8000-00000000000b", name: "Demo Tenant B", suffix: "B", device: "dev-b1", local: "b" },
] as const;

function required(name: string): string {
  const v = process.env[name];
  if (!v || v.length < 16) throw new Error(`${name} is required (min 16 chars)`);
  return v;
}

export const sha256Hex = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

async function main() {
  const pool = new pg.Pool({ connectionString: required("DATABASE_URL"), max: 2 });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  try {
    for (const t of TENANTS) {
      await prisma.tenant.upsert({ where: { id: t.id }, update: { name: t.name }, create: { id: t.id, name: t.name } });
      const keyHash = sha256Hex(required(`DEVICE_${t.suffix}_KEY`));
      await prisma.device.upsert({
        where: { externalId: t.device },
        update: { keyHash, enabled: true },
        create: { tenantId: t.id, externalId: t.device, keyHash, enabled: true },
      });
      for (const role of ["VIEWER", "OPERATOR"] as const) {
        const email = `${role.toLowerCase()}-${t.local}@example.test`;
        const passwordHash = await bcrypt.hash(required(`${role}_${t.suffix}_PASSWORD`), 10);
        await prisma.user.upsert({
          where: { email },
          update: { passwordHash, role, tenantId: t.id },
          create: { email, passwordHash, role, tenantId: t.id },
        });
      }
    }
    const counts = { tenants: await prisma.tenant.count(), devices: await prisma.device.count(), users: await prisma.user.count() };
    console.log(JSON.stringify({ level: "info", service: "seed", msg: "seed 완료", ...counts }));
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }
}

main().catch((err) => {
  console.error(JSON.stringify({ level: "error", service: "seed", msg: "seed 실패", error: String(err?.message ?? err) }));
  process.exit(1);
});
