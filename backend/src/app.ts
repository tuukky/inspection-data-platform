import "reflect-metadata";
import { Module } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { JwtModule } from "@nestjs/jwt";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { DocumentBuilder, SwaggerModule } from "@nestjs/swagger";
import express from "express";
import { APP_CONFIG, type AppConfig } from "./config.js";
import { Db, Readiness } from "./db.js";
import { AnalyzerClient } from "./analyzer.js";
import { IngestRepository } from "./ingest/ingest.repository.js";
import { TcpGateway, DEFAULT_TIMEOUTS } from "./ingest/tcp-gateway.js";
import { JobsRepository, type ClaimedJob } from "./jobs/jobs.repository.js";
import { JobWorker } from "./jobs/job-worker.js";
import { AuthGuard, AuthService, LoginRateLimiter } from "./auth.js";
import { InspectionsService } from "./inspections.js";
import { AuthController, HealthController, InspectionsController } from "./controllers.js";
import { ErrorFilter, requestContext } from "./common/http.js";
import { findUp } from "./common/find-up.js";
import { log } from "./common/logger.js";

export interface RuntimeOptions {
  /** 테스트용 연결점 (T09 IPC 장벽). 운영에서는 절대 설정하지 않는다. */
  afterClaim?: (job: ClaimedJob) => Promise<void>;
  limiter?: LoginRateLimiter;
  httpHost?: string;
  tcpHost?: string;
}

export interface Runtime {
  app: NestExpressApplication;
  db: Db;
  gateway: TcpGateway;
  worker: JobWorker;
  analyzer: AnalyzerClient;
  readiness: Readiness;
  httpPort: number;
  tcpPort: number;
  shutdown(): Promise<void>;
}

export async function buildRuntime(config: AppConfig, opts: RuntimeOptions = {}): Promise<Runtime> {
  const db = new Db(config.databaseUrl);
  const analyzer = new AnalyzerClient(config.analyzerAddr);
  const gateway = new TcpGateway(new IngestRepository(db, config.modelVersion), DEFAULT_TIMEOUTS);
  const jobs = new JobsRepository(db, config.modelVersion);
  const worker = new JobWorker(jobs, analyzer, { concurrency: config.workerConcurrency, pollMs: 500, reapMs: 1000 }, opts.afterClaim);
  const readiness = new Readiness(db, () => gateway.listening);

  @Module({
    imports: [JwtModule.register({ secret: config.jwtSecret, signOptions: { algorithm: "HS256" } })],
    controllers: [AuthController, InspectionsController, HealthController],
    providers: [
      AuthService,
      AuthGuard,
      InspectionsService,
      { provide: APP_CONFIG, useValue: config },
      { provide: Db, useValue: db },
      { provide: JobsRepository, useValue: jobs },
      { provide: AnalyzerClient, useValue: analyzer },
      { provide: Readiness, useValue: readiness },
      { provide: LoginRateLimiter, useValue: opts.limiter ?? new LoginRateLimiter() },
    ],
  })
  class AppModule {}

  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bodyParser: false,
    logger: ["error", "warn"],
  });
  app.disable("x-powered-by");
  app.use(requestContext);
  app.use(express.json({ limit: "16kb", strict: true, type: "application/json" }));
  app.useGlobalFilters(new ErrorFilter());

  const doc = SwaggerModule.createDocument(
    app,
    new DocumentBuilder()
      .setTitle("산업 검사 데이터 플랫폼 API")
      .setDescription("합성 데이터 시연용 API. 오류는 {code,message,requestId}. 목록은 커서 페이지네이션.")
      .setVersion("1.0")
      .addBearerAuth({ type: "http", scheme: "bearer", bearerFormat: "JWT" })
      .build(),
  );
  SwaggerModule.setup("docs", app, doc, { jsonDocumentUrl: "docs/openapi.json" });

  const publicIndex = findUp(["public/index.html"]);
  if (publicIndex) app.useStaticAssets(publicIndex.slice(0, -"index.html".length), { index: "index.html" });

  await app.listen(config.httpPort, opts.httpHost ?? "0.0.0.0");
  readiness.httpListening = true;
  const httpPort = (app.getHttpServer().address() as { port: number }).port;
  const tcpPort = await gateway.listen(config.tcpPort, opts.tcpHost ?? "0.0.0.0");
  analyzer.startHealthMonitor();
  if (config.workerEnabled) worker.start();
  log("info", "app 기동 완료", { httpPort, tcpPort, modelVersion: config.modelVersion });

  let closing: Promise<void> | null = null;
  const shutdown = () =>
    (closing ??= (async () => {
      readiness.httpListening = false;
      log("info", "종료 시작");
      await Promise.all([gateway.close(5000), worker.stop(5000)]);
      await app.close();
      analyzer.close();
      await db.close();
      log("info", "종료 완료");
    })());

  return { app, db, gateway, worker, analyzer, readiness, httpPort, tcpPort, shutdown };
}
