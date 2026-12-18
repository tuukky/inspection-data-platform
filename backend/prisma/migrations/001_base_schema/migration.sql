-- 001 기본 스키마 (DESIGN.md §4). 시각은 timestamptz(3), 업무 ID는 모두 UUID.

-- 모든 임대·순서 판단에 쓰는 밀리초 단위 DB 시계 하나 (DESIGN.md §5.3).
CREATE FUNCTION iidp_now() RETURNS timestamptz(3)
  LANGUAGE sql VOLATILE AS $$ SELECT date_trunc('milliseconds', clock_timestamp()) $$;

CREATE TYPE "UserRole" AS ENUM ('VIEWER', 'OPERATOR');
CREATE TYPE "JobState" AS ENUM ('QUEUED', 'RUNNING', 'RETRY_WAIT', 'SUCCEEDED', 'FAILED');
CREATE TYPE "Decision" AS ENUM ('NORMAL', 'REVIEW');

CREATE TABLE tenants (
  id   uuid PRIMARY KEY,
  name text NOT NULL UNIQUE CHECK (length(name) BETWEEN 1 AND 100)
);

CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants (id),
  email         text NOT NULL UNIQUE CHECK (email = lower(email) AND length(email) BETWEEN 3 AND 254),
  password_hash text NOT NULL,
  role          "UserRole" NOT NULL
);

CREATE TABLE devices (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants (id),
  external_id text NOT NULL UNIQUE CHECK (external_id ~ '^[a-z0-9-]{1,40}$'),
  key_hash    char(64) NOT NULL CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  enabled     boolean NOT NULL DEFAULT true,
  CONSTRAINT devices_tenant_id_id_key UNIQUE (tenant_id, id)
);

CREATE TABLE inspections (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL,
  device_id      uuid NOT NULL,
  message_id     uuid NOT NULL,
  payload_hash   char(64) NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  asset_code     varchar(40) NOT NULL CHECK (asset_code ~ '^[A-Z0-9-]{1,40}$'),
  observed_at    timestamptz(3) NOT NULL,
  received_at    timestamptz(3) NOT NULL DEFAULT iidp_now(),
  sample_rate_hz integer NOT NULL CHECK (sample_rate_hz BETWEEN 1 AND 100000),
  samples        integer[] NOT NULL CHECK (
                   array_ndims(samples) = 1
                   AND cardinality(samples) BETWEEN 8 AND 2048
                   AND array_position(samples, NULL) IS NULL
                   AND -32768 <= ALL (samples) AND 32767 >= ALL (samples)),
  CONSTRAINT inspections_device_fkey FOREIGN KEY (tenant_id, device_id) REFERENCES devices (tenant_id, id),
  CONSTRAINT inspections_device_id_message_id_key UNIQUE (device_id, message_id)
);
CREATE INDEX inspections_tenant_id_received_at_id_idx ON inspections (tenant_id, received_at DESC, id DESC);

CREATE TABLE analysis_jobs (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  inspection_id uuid NOT NULL REFERENCES inspections (id),
  model_version text NOT NULL CHECK (length(model_version) BETWEEN 1 AND 64),
  state         "JobState" NOT NULL,
  cycle         integer NOT NULL,
  attempt       integer NOT NULL,
  event_seq     integer NOT NULL,
  available_at  timestamptz(3) NOT NULL,
  lease_until   timestamptz(3),
  claim_token   uuid,
  last_error    text,
  created_at    timestamptz(3) NOT NULL DEFAULT iidp_now(),
  updated_at    timestamptz(3) NOT NULL DEFAULT iidp_now(),
  CONSTRAINT analysis_jobs_inspection_id_model_version_key UNIQUE (inspection_id, model_version),
  CONSTRAINT analysis_jobs_id_model_version_key UNIQUE (id, model_version)
);

CREATE TABLE analysis_results (
  job_id        uuid PRIMARY KEY,
  score         double precision NOT NULL,
  decision      "Decision" NOT NULL,
  reason        text NOT NULL,
  model_version text NOT NULL,
  completed_at  timestamptz(3) NOT NULL,
  -- 결과의 model_version은 해당 작업의 model_version과 같아야 함
  CONSTRAINT analysis_results_job_fkey FOREIGN KEY (job_id, model_version) REFERENCES analysis_jobs (id, model_version),
  CONSTRAINT analysis_results_job_id_model_version_key UNIQUE (job_id, model_version)
);

CREATE TABLE job_events (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id        uuid NOT NULL REFERENCES analysis_jobs (id),
  seq           integer NOT NULL,
  cycle         integer NOT NULL,
  from_state    "JobState",
  to_state      "JobState" NOT NULL,
  attempt       integer NOT NULL,
  code          text NOT NULL,
  actor_user_id uuid REFERENCES users (id),
  request_id    text,
  created_at    timestamptz(3) NOT NULL DEFAULT iidp_now(),
  CONSTRAINT job_events_job_id_seq_key UNIQUE (job_id, seq)
);
