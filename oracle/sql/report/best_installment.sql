WITH eligible AS (
    SELECT catalog_row_id, phone_id, phone_name, UPPER(TRIM(color)) AS color, initial_payment
    FROM etl_test.phone_catalog
    WHERE installment = :installment
      AND UPPER(country) LIKE :country
      AND date_delivery >= :delivered_from
      AND quantity > 0
      AND TRIM(color) IS NOT NULL
      AND initial_payment IS NOT NULL
)
SELECT phone_id,
       MIN(phone_name) KEEP (DENSE_RANK FIRST ORDER BY initial_payment, catalog_row_id) AS phone_name,
       MIN(initial_payment) AS initial_payment,
       COUNT(DISTINCT color) AS color_count
FROM eligible
GROUP BY phone_id
HAVING COUNT(DISTINCT color) >= :minimum_colors
ORDER BY initial_payment, phone_id
FETCH FIRST 1 ROW ONLY
