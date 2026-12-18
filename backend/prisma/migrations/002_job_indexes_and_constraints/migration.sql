-- 002 작업 조회 인덱스, 범위·상태 제약, 불변식 트리거 (DESIGN.md §4.1, §4.2).

CREATE INDEX analysis_jobs_state_available_at_idx ON analysis_jobs (state, available_at);
CREATE INDEX analysis_jobs_state_lease_until_idx ON analysis_jobs (state, lease_until);

ALTER TABLE analysis_jobs
  ADD CONSTRAINT analysis_jobs_cycle_check     CHECK (cycle >= 1),
  ADD CONSTRAINT analysis_jobs_attempt_check   CHECK (attempt BETWEEN 0 AND 3),
  ADD CONSTRAINT analysis_jobs_event_seq_check CHECK (event_seq >= 1),
  -- claim_token과 lease_until은 함께 있으며 RUNNING일 때만 있음
  ADD CONSTRAINT analysis_jobs_lease_check CHECK (
        (state = 'RUNNING' AND claim_token IS NOT NULL AND lease_until IS NOT NULL)
     OR (state <> 'RUNNING' AND claim_token IS NULL AND lease_until IS NULL)),
  ADD CONSTRAINT analysis_jobs_attempt_state_check CHECK (
        (state = 'QUEUED' AND attempt = 0)
     OR (state = 'RETRY_WAIT' AND attempt BETWEEN 1 AND 2)
     OR (state IN ('RUNNING', 'SUCCEEDED', 'FAILED') AND attempt BETWEEN 1 AND 3)),
  -- last_error는 재시도 대기 중이거나 실패한 뒤에만 코드를 가짐
  ADD CONSTRAINT analysis_jobs_last_error_check CHECK (
        (state IN ('RETRY_WAIT', 'FAILED')) = (last_error IS NOT NULL)),
  ADD CONSTRAINT analysis_jobs_last_error_format_check CHECK (last_error IS NULL OR last_error ~ '^[A-Z_]{1,40}$');

ALTER TABLE analysis_results
  ADD CONSTRAINT analysis_results_score_check  CHECK (score >= 0 AND score <= 1 AND score <> 'NaN'::double precision),
  ADD CONSTRAINT analysis_results_reason_check CHECK (reason ~ '^[A-Z_]{1,64}$');

ALTER TABLE job_events
  ADD CONSTRAINT job_events_seq_check     CHECK (seq >= 1),
  ADD CONSTRAINT job_events_cycle_check   CHECK (cycle >= 1),
  ADD CONSTRAINT job_events_attempt_check CHECK (attempt BETWEEN 0 AND 3),
  ADD CONSTRAINT job_events_code_check    CHECK (code ~ '^[A-Z_]{1,40}$');

-- 원본·결과·이벤트는 삽입 후 변경 불가.
CREATE FUNCTION iidp_reject_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '%은(는) 추가 전용 테이블 (% 거부)', TG_TABLE_NAME, TG_OP USING ERRCODE = 'P0001';
END $$;

CREATE TRIGGER inspections_immutable BEFORE UPDATE OR DELETE ON inspections
  FOR EACH ROW EXECUTE FUNCTION iidp_reject_mutation();
CREATE TRIGGER analysis_results_immutable BEFORE UPDATE OR DELETE ON analysis_results
  FOR EACH ROW EXECUTE FUNCTION iidp_reject_mutation();
CREATE TRIGGER job_events_immutable BEFORE UPDATE OR DELETE ON job_events
  FOR EACH ROW EXECUTE FUNCTION iidp_reject_mutation();
CREATE TRIGGER analysis_jobs_no_delete BEFORE DELETE ON analysis_jobs
  FOR EACH ROW EXECUTE FUNCTION iidp_reject_mutation();

-- 커밋 시점: SUCCEEDED ⇔ 결과 정확히 1개, 마지막 이벤트가 작업 행과 일치.
CREATE FUNCTION iidp_check_job_consistency() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  -- TG_ARGV[0]은 트리거가 걸린 테이블에서 작업 ID를 담은 열 이름
  jid uuid := (to_jsonb(NEW) ->> TG_ARGV[0])::uuid;
  j analysis_jobs%ROWTYPE;
  has_result boolean;
  last_ev job_events%ROWTYPE;
  ev_count integer;
BEGIN
  SELECT * INTO j FROM analysis_jobs WHERE id = jid;
  SELECT EXISTS (SELECT 1 FROM analysis_results WHERE job_id = jid) INTO has_result;
  IF (j.state = 'SUCCEEDED') <> has_result THEN
    RAISE EXCEPTION '작업 %의 상태 %가 결과 존재 여부 %와 맞지 않음', jid, j.state, has_result USING ERRCODE = 'P0002';
  END IF;
  SELECT count(*) INTO ev_count FROM job_events WHERE job_id = jid;
  SELECT * INTO last_ev FROM job_events WHERE job_id = jid ORDER BY seq DESC LIMIT 1;
  IF ev_count <> j.event_seq OR last_ev.seq <> j.event_seq OR last_ev.to_state <> j.state
     OR last_ev.cycle <> j.cycle OR last_ev.attempt <> j.attempt THEN
    RAISE EXCEPTION '작업 %의 이벤트 순번 불일치 (event_seq %, 이벤트 %개)', jid, j.event_seq, ev_count USING ERRCODE = 'P0003';
  END IF;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER analysis_jobs_consistency AFTER INSERT OR UPDATE ON analysis_jobs
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION iidp_check_job_consistency('id');
CREATE CONSTRAINT TRIGGER analysis_results_consistency AFTER INSERT ON analysis_results
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION iidp_check_job_consistency('job_id');
CREATE CONSTRAINT TRIGGER job_events_consistency AFTER INSERT ON job_events
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION iidp_check_job_consistency('job_id');
