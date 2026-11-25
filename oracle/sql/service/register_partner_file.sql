CREATE OR REPLACE PROCEDURE register_partner_file(
    p_file_id IN VARCHAR2,
    p_partner_id IN VARCHAR2,
    p_filename IN VARCHAR2,
    p_received_at IN TIMESTAMP,
    p_checksum IN VARCHAR2,
    p_byte_count IN NUMBER,
    p_upload_complete IN NUMBER
) AUTHID DEFINER AS
    matches_count NUMBER;
BEGIN
    BEGIN
        INSERT INTO partner_etl_partners (partner_id) VALUES (p_partner_id);
    EXCEPTION WHEN DUP_VAL_ON_INDEX THEN NULL;
    END;

    BEGIN
        INSERT INTO partner_etl_files (
            file_id, partner_id, filename, received_at, checksum, byte_count, upload_complete
        ) VALUES (
            p_file_id, p_partner_id, p_filename, p_received_at, p_checksum, p_byte_count, p_upload_complete
        );
    EXCEPTION
        WHEN DUP_VAL_ON_INDEX THEN
            SELECT COUNT(*) INTO matches_count
              FROM partner_etl_files
             WHERE file_id = p_file_id AND partner_id = p_partner_id AND checksum = p_checksum
               AND byte_count = p_byte_count AND upload_complete = p_upload_complete
               AND received_at = p_received_at AND filename = p_filename;
            IF matches_count != 1 THEN
                RAISE_APPLICATION_ERROR(-20001, 'File metadata conflicts with the registered upload');
            END IF;
    END;
END;
