SELECT COUNT(*) AS total
FROM etl_test.partner_etl_accepted r
JOIN etl_test.partner_etl_files f ON f.file_id = :file_id
WHERE r.attempt_id = :attempt
  AND NOT EXISTS (
      SELECT 1 FROM etl_test.partner_calls c
      WHERE c.partner_id = f.partner_id AND c.call_id = r.call_id
  )
