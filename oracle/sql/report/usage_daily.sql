SELECT f.file_id, f.file_name, f.file_date,
       COUNT(DISTINCT d.party_id) AS unique_subscribers,
       COUNT(d.file_id) AS total_events,
       COUNT(CASE WHEN d.service_id = :voice THEN 1 END) AS calls,
       SUM(CASE WHEN d.service_id = :voice THEN NVL(d.call_duration, 0) ELSE 0 END) / 60 AS call_minutes,
       COUNT(CASE WHEN d.service_id = :sms THEN 1 END) AS sms,
       SUM(CASE WHEN d.service_id = :data THEN NVL(d.total_volume, 0) ELSE 0 END) / 1000000 AS internet_mb,
       SUM(NVL(d.charge_amount, 0)) AS charge_without_discount,
       SUM(NVL(d.charge_amount, 0) - NVL(d.discount_amount, 0)) AS charge_with_discount
FROM etl_test.usage_file_history f
LEFT JOIN etl_test.usage_data_history d ON d.file_id = f.file_id
WHERE f.file_date >= :day_start AND f.file_date < :day_end
GROUP BY f.file_id, f.file_name, f.file_date
ORDER BY f.file_id
