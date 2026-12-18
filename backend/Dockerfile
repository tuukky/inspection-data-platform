# 빌드 컨텍스트: 프로젝트 루트. 대상: test, migrate, app.
FROM node:24-bookworm-slim AS deps
ENV NPM_CONFIG_UPDATE_NOTIFIER=false NPM_CONFIG_FUND=false NPM_CONFIG_AUDIT=false
WORKDIR /app
COPY backend/package.json backend/package-lock.json ./
RUN npm ci

FROM deps AS build
COPY backend/tsconfig.json backend/tsconfig.build.json backend/jest.config.js backend/prisma.config.ts ./
COPY backend/prisma ./prisma
COPY backend/src ./src
# 접속되지 않는 자리표시 URL. `prisma generate`만 이 값을 본다.
RUN DATABASE_URL="postgresql://build:build@127.0.0.1:1/build" npx prisma generate
RUN npm run typecheck && npm run build

# 타입 검사·빌드·단위 테스트 (DB 없음). 통합 테스트는 같은 이미지에서 시험용 DB와 함께 실행한다.
FROM build AS test
COPY backend/test ./test
COPY backend/public ./public
COPY fixtures ./fixtures
COPY contracts ./proto
ENV NODE_ENV=test
CMD ["npm", "run", "check"]

# prisma migrate deploy + seed. CLI, 마이그레이션, seed 실행기, 생성된 클라이언트를 포함한다.
FROM node:24-bookworm-slim AS migrate
ENV NPM_CONFIG_UPDATE_NOTIFIER=false
WORKDIR /app
COPY --from=build /app/package.json /app/package-lock.json /app/prisma.config.ts ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/prisma ./prisma
COPY --from=build /app/dist ./dist
USER node
CMD ["npm", "run", "db:deploy-seed"]

# 실행용: 빌드된 JS, 생성된 클라이언트, 런타임 의존성, public, proto. seed 비밀값·테스트 코드 없음.
FROM node:24-bookworm-slim AS app
ENV NODE_ENV=production NPM_CONFIG_UPDATE_NOTIFIER=false NPM_CONFIG_FUND=false NPM_CONFIG_AUDIT=false
WORKDIR /app
COPY backend/package.json backend/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist/src ./dist/src
COPY backend/public ./public
COPY contracts ./proto
USER node
EXPOSE 18080 19001
CMD ["node", "dist/src/main.js"]
