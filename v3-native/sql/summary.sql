-- Independent measurements by source, model and measurement kind.
-- No request text, session IDs, accounts, paths, or raw records leave SQLite.
SELECT source_id,
       COALESCE(model, 'Unattributed') AS model,
       measurement_kind,
       COUNT(*) AS events,
       COUNT(CASE WHEN measurement_kind = 'streaming_generation'
                    AND visible_output_tokens > 0 AND generation_duration_ms >= 50
                  THEN 1 END) AS tps_samples,
       SUM(CASE WHEN measurement_kind = 'streaming_generation'
                    AND visible_output_tokens > 0 AND generation_duration_ms >= 50
                  THEN visible_output_tokens END) * 1000.0 /
       NULLIF(SUM(CASE WHEN measurement_kind = 'streaming_generation'
                    AND visible_output_tokens > 0 AND generation_duration_ms >= 50
                  THEN generation_duration_ms END), 0) AS weighted_tps,
       COUNT(CASE WHEN context_window_tokens > 0
                    AND context_used_tokens BETWEEN 0 AND context_window_tokens
                  THEN 1 END) AS context_samples,
       AVG(CASE WHEN context_window_tokens > 0
                    AND context_used_tokens BETWEEN 0 AND context_window_tokens
                  THEN 100.0 * context_used_tokens / context_window_tokens END) AS context_pct,
       SUM(CASE WHEN compacted_count >= 0 THEN compacted_count END) AS compactions
FROM performance_events
WHERE period_key >= ?1 AND period_key <= ?2
GROUP BY source_id, COALESCE(model, 'Unattributed'), measurement_kind
ORDER BY source_id, model, measurement_kind
