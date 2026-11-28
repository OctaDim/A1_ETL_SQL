MERGE INTO etl_test.partner_calls c
USING (
    SELECT r.call_id, r.subscriber_id, r.start_time, r.duration_sec, r.cost, r.status,
           f.partner_id, f.file_id, f.received_at
    FROM etl_test.partner_etl_accepted r
    JOIN etl_test.partner_etl_files f ON f.file_id = :file_id
    WHERE r.attempt_id = :attempt
) s
ON (c.partner_id = s.partner_id AND c.call_id = s.call_id)
WHEN MATCHED THEN UPDATE SET
    c.subscriber_id = s.subscriber_id,
    c.start_time = s.start_time,
    c.duration_sec = s.duration_sec,
    c.cost = s.cost,
    c.status = s.status,
    c.source_file = s.file_id,
    c.source_received_at = s.received_at,
    c.updated = SYS_EXTRACT_UTC(SYSTIMESTAMP)
WHERE s.received_at > c.source_received_at
   OR (s.received_at = c.source_received_at AND s.file_id > c.source_file)
   OR (s.file_id = c.source_file AND
       (c.subscriber_id <> s.subscriber_id OR c.start_time <> s.start_time
        OR c.duration_sec <> s.duration_sec OR c.cost <> s.cost OR c.status <> s.status))
WHEN NOT MATCHED THEN INSERT (
    partner_id, call_id, subscriber_id, start_time, duration_sec, cost, status, source_file,
    source_received_at
) VALUES (
    s.partner_id, s.call_id, s.subscriber_id, s.start_time, s.duration_sec, s.cost, s.status,
    s.file_id, s.received_at
)
