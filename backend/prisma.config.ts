// Prisma CLI 설정. dotenv는 로컬 실행용이며, 컨테이너는 Compose에서 환경변수를 받는다.
import "dotenv/config";
import { defineConfig, env } from "prisma/config";

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: { path: "prisma/migrations" },
  datasource: { url: env("DATABASE_URL") },
});
