// T09 자식 프로세스: dist/의 실제 app. T09_JOB_ID 선점이 커밋된 직후 IPC 장벽에서 멈춘다.
// test/integration/t09.int.test.ts만 실행하며 운영 이미지에는 들어가지 않는다.
import { buildRuntime } from "../../dist/src/app.js";
import { loadConfig } from "../../dist/src/config.js";

const target = process.env.T09_JOB_ID;
const barrier = process.env.T09_BARRIER === "1";
const config = { ...loadConfig(process.env), httpPort: 0, tcpPort: 0 };
const rt = await buildRuntime(config, {
  httpHost: "127.0.0.1",
  tcpHost: "127.0.0.1",
  afterClaim: async (job) => {
    if (barrier && job.jobId === target) {
      process.send?.({ type: "claimed", jobId: job.jobId });
      await new Promise(() => {}); // 계속 대기, 부모가 강제 종료함
    }
  },
});
process.send?.({ type: "ready", httpPort: rt.httpPort });
process.on("message", async (m) => {
  if (m === "stop") {
    await rt.shutdown();
    process.exit(0);
  }
});
