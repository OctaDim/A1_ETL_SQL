INSERT ALL
    WHEN conflicting = 0 AND line_number = first_line THEN
        INTO etl_test.partner_etl_accepted (
            attempt_id, line_number, call_id, subscriber_id, start_time, duration_sec, cost, status
        )
        VALUES (attempt_id, line_number, call_id, subscriber_id, start_time, duration_sec, cost, status)
    ELSE
        INTO etl_test.partner_etl_stage_rejected (line_number, call_id, reason)
        VALUES (line_number, call_id, reason)
WITH groups_by_call AS (
    SELECT call_id, MIN(line_number) AS first_line,
           CASE WHEN MIN(subscriber_id) <> MAX(subscriber_id)
                  OR MIN(start_time) <> MAX(start_time)
                  OR MIN(duration_sec) <> MAX(duration_sec)
                  OR MIN(cost) <> MAX(cost)
                  OR MIN(status) <> MAX(status)
                THEN 1 ELSE 0 END AS conflicting
    FROM etl_test.partner_etl_stage_rows
    GROUP BY call_id
)
SELECT :attempt AS attempt_id, r.line_number, r.call_id, r.subscriber_id, r.start_time,
       r.duration_sec, r.cost, r.status, g.first_line, g.conflicting,
       CASE g.conflicting WHEN 1 THEN 'conflicting_call_id' ELSE 'duplicate_call_id' END AS reason
FROM etl_test.partner_etl_stage_rows r
JOIN groups_by_call g ON g.call_id = r.call_id
