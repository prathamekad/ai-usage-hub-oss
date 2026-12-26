CREATE TABLE performance_events (
 source_id TEXT NOT NULL, model TEXT, measurement_kind TEXT NOT NULL, period_key TEXT NOT NULL,
 visible_output_tokens INTEGER, generation_duration_ms REAL, context_used_tokens INTEGER,
 context_window_tokens INTEGER, compacted_count INTEGER
);
INSERT INTO performance_events VALUES
 ('antigravity-perf','Fixture A','streaming_generation','2026-11-30',100,1000,500,1000,0),
 ('antigravity-perf','Fixture A','streaming_generation','2026-12-01',300,2000,700,1000,2),
 ('antigravity-perf','Fixture A','streaming_generation','2026-12-01',NULL,2000,NULL,1000,NULL),
 ('hermes-perf','Fixture B','turn_completion','2026-12-01',100,1000,NULL,NULL,NULL),
 ('codex-perf','Fixture C','streaming_generation','2026-12-01',10,10,2000,1000,NULL),
 ('antigravity-perf','Fixture A','streaming_generation','2026-10-01',1000,1000,1000,1000,9);
