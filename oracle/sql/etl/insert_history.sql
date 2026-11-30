INSERT INTO etl_test.partner_call_history (
    call_row_id, source_file, start_time, previous_values, new_values
)
SELECT c.id, f.file_id, r.start_time,
       JSON_OBJECT(
           'subscriber_id' VALUE c.subscriber_id,
           'start_time' VALUE TO_CHAR(c.start_time, 'YYYY-MM-DD"T"HH24:MI:SS.FF6"Z"'),
           'duration_sec' VALUE c.duration_sec,
           'cost' VALUE TO_CHAR(c.cost, 'TM9', 'NLS_NUMERIC_CHARACTERS=''.,'''),
           'status' VALUE c.status,
           'source_file' VALUE c.source_file
       ),
       JSON_OBJECT(
           'subscriber_id' VALUE r.subscriber_id,
           'start_time' VALUE TO_CHAR(r.start_time, 'YYYY-MM-DD"T"HH24:MI:SS.FF6"Z"'),
           'duration_sec' VALUE r.duration_sec,
           'cost' VALUE TO_CHAR(r.cost, 'TM9', 'NLS_NUMERIC_CHARACTERS=''.,'''),
           'status' VALUE r.status,
           'source_file' VALUE f.file_id
       )
FROM etl_test.partner_etl_accepted r
JOIN etl_test.partner_etl_files f ON f.file_id = :file_id
JOIN etl_test.partner_calls c ON c.partner_id = f.partner_id AND c.call_id = r.call_id
WHERE r.attempt_id = :attempt
  AND (f.received_at > c.source_received_at
       OR (f.received_at = c.source_received_at AND f.file_id >= c.source_file))
  AND (c.subscriber_id <> r.subscriber_id OR c.start_time <> r.start_time
       OR c.duration_sec <> r.duration_sec OR c.cost <> r.cost OR c.status <> r.status)
