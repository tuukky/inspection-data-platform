// Swagger 문서 전용 스키마 클래스 (검증은 src/common/validation.ts가 한다).
import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";

export class LoginBody {
  @ApiProperty({ example: "operator-a@example.test" }) email!: string;
  @ApiProperty({ example: "<OPERATOR_A_PASSWORD>" }) password!: string;
}
export class LoginResponse {
  @ApiProperty() accessToken!: string;
  @ApiProperty({ example: 1800, description: "seconds" }) expiresIn!: number;
}
export class ErrorResponse {
  @ApiProperty({ example: "NOT_RETRYABLE" }) code!: string;
  @ApiProperty({ example: "재처리할 수 없는 상태입니다." }) message!: string;
  @ApiProperty({ example: "5f0c6c1e-8a51-4b8e-9d7e-3f3f0b5a2c11" }) requestId!: string;
}
export class JobView {
  @ApiProperty() id!: string;
  @ApiProperty({ enum: ["QUEUED", "RUNNING", "RETRY_WAIT", "SUCCEEDED", "FAILED"] }) state!: string;
  @ApiProperty({ example: 1 }) cycle!: number;
  @ApiProperty({ example: 1 }) attempt!: number;
  @ApiProperty({ example: "demo-peak-v1" }) modelVersion!: string;
  @ApiProperty({ nullable: true, type: String, example: null }) lastError!: string | null;
}
export class ResultView {
  @ApiProperty({ example: 0.75 }) score!: number;
  @ApiProperty({ enum: ["NORMAL", "REVIEW"] }) decision!: string;
  @ApiProperty({ example: "PEAK_AT_OR_ABOVE_THRESHOLD" }) reason!: string;
  @ApiProperty() completedAt!: string;
}
export class InspectionItem {
  @ApiProperty() id!: string;
  @ApiProperty({ example: "dev-a1" }) deviceId!: string;
  @ApiProperty() messageId!: string;
  @ApiProperty({ example: "PUMP-01" }) assetCode!: string;
  @ApiProperty() observedAt!: string;
  @ApiProperty() receivedAt!: string;
  @ApiProperty({ example: 1000 }) sampleRateHz!: number;
  @ApiProperty({ type: JobView, nullable: true }) job!: JobView | null;
  @ApiProperty({ type: ResultView, nullable: true }) result!: ResultView | null;
}
export class InspectionDetail extends InspectionItem {
  @ApiProperty({ type: [Number], example: [0, 1, -1, 0, 1, 0, 0, 12] }) samples!: number[];
}
export class InspectionPage {
  @ApiProperty({ type: [InspectionItem] }) items!: InspectionItem[];
  @ApiProperty({ nullable: true, type: String, description: "base64url([receivedAt,id]). 마지막 페이지에서는 null" })
  nextCursor!: string | null;
}
export class EventView {
  @ApiProperty() seq!: number;
  @ApiProperty() cycle!: number;
  @ApiProperty() attempt!: number;
  @ApiProperty({ nullable: true, type: String }) fromState!: string | null;
  @ApiProperty() toState!: string;
  @ApiProperty({ example: "CLAIMED" }) code!: string;
  @ApiProperty() createdAt!: string;
  @ApiProperty({ nullable: true, type: String }) actorUserId!: string | null;
  @ApiProperty({ nullable: true, type: String }) requestId!: string | null;
}
export class EventPage {
  @ApiProperty({ type: [EventView] }) items!: EventView[];
}
export class RetryBody {
  @ApiProperty({ example: 1, description: "호출자가 마지막으로 본 작업의 현재 회차" }) expectedCycle!: number;
}
export class RetryResponse {
  @ApiProperty() jobId!: string;
  @ApiProperty({ example: 2 }) cycle!: number;
  @ApiProperty({ example: "QUEUED" }) state!: string;
}
export class SummaryResponse {
  @ApiProperty() total!: number;
  @ApiProperty({ description: "QUEUED + RUNNING + RETRY_WAIT" }) pending!: number;
  @ApiProperty() succeeded!: number;
  @ApiProperty() failed!: number;
  @ApiProperty({ description: "성공 건 중 검토 필요 건수" }) review!: number;
  @ApiProperty({ enum: ["ready", "degraded"] }) analyzerStatus!: string;
  @ApiProperty() asOf!: string;
}
export class StatusResponse {
  @ApiProperty({ example: "ok" }) status!: string;
}
export class ListQueryDoc {
  @ApiPropertyOptional({ example: "dev-a1" }) deviceId?: string;
  @ApiPropertyOptional({ enum: ["QUEUED", "RUNNING", "RETRY_WAIT", "SUCCEEDED", "FAILED"] }) state?: string;
  @ApiPropertyOptional({ enum: ["NORMAL", "REVIEW"] }) decision?: string;
  @ApiPropertyOptional({ description: "inclusive, ISO 8601 UTC" }) from?: string;
  @ApiPropertyOptional({ description: "exclusive, ISO 8601 UTC" }) to?: string;
  @ApiPropertyOptional() cursor?: string;
  @ApiPropertyOptional({ minimum: 1, maximum: 100, default: 20 }) limit?: number;
}
