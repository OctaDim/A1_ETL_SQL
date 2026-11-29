CREATE OR REPLACE PROCEDURE count_prefixed_tables(
    ds_count OUT NUMBER, ref_count OUT NUMBER, message OUT VARCHAR2
) AUTHID DEFINER AS
BEGIN
    SELECT COUNT(CASE WHEN table_name LIKE 'DS%' THEN 1 END),
           COUNT(CASE WHEN table_name LIKE 'REF%' THEN 1 END)
      INTO ds_count, ref_count
      FROM user_tables
     WHERE table_name LIKE 'DS%' OR table_name LIKE 'REF%';

    message := 'DS: ' || ds_count || ', REF: ' || ref_count || ', total: ' || (ds_count + ref_count);
    DBMS_OUTPUT.PUT_LINE(message);
END;
