SELECT column_name, data_type,
       CASE WHEN data_type IN ('CHAR', 'VARCHAR2') THEN char_length END,
       nullable
FROM user_tab_columns
WHERE table_name = :table_name
ORDER BY column_id
