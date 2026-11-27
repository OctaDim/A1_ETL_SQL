CREATE TABLE partner_etl_partners (
    partner_id VARCHAR2(64 CHAR) PRIMARY KEY,
    created TIMESTAMP(6) DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
    updated TIMESTAMP(6) DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL
)
/
CREATE TABLE partner_etl_files (
    file_id CHAR(32) PRIMARY KEY,
    partner_id VARCHAR2(64 CHAR) NOT NULL REFERENCES partner_etl_partners(partner_id),
    filename VARCHAR2(255 CHAR) NOT NULL,
    received_at TIMESTAMP(6) NOT NULL,
    checksum CHAR(64) NOT NULL,
    byte_count NUMBER(18) NOT NULL,
    upload_complete NUMBER(1) NOT NULL CHECK (upload_complete IN (0, 1)),
    state VARCHAR2(16) DEFAULT 'pending' NOT NULL,
    latest_attempt NUMBER,
    created TIMESTAMP(6) DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
    updated TIMESTAMP(6) DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL
)
/
CREATE INDEX partner_files_period ON partner_etl_files (partner_id, received_at, file_id)
/
CREATE INDEX partner_files_checksum ON partner_etl_files (partner_id, checksum, upload_complete, state)
/
CREATE TABLE partner_etl_attempts (
    id NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    file_id CHAR(32) NOT NULL REFERENCES partner_etl_files(file_id),
    run_id VARCHAR2(250 CHAR) NOT NULL,
    mode_name VARCHAR2(16) NOT NULL,
    state VARCHAR2(16) NOT NULL,
    rows_read NUMBER DEFAULT 0 NOT NULL,
    accepted NUMBER DEFAULT 0 NOT NULL,
    rejected NUMBER DEFAULT 0 NOT NULL,
    changed NUMBER DEFAULT 0 NOT NULL,
    file_error VARCHAR2(48),
    duplicate_of CHAR(32) REFERENCES partner_etl_files(file_id),
    created TIMESTAMP(6) DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
    updated TIMESTAMP(6) DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
    UNIQUE (file_id, run_id)
)
/
CREATE TABLE partner_etl_accepted (
    attempt_id NUMBER NOT NULL REFERENCES partner_etl_attempts(id),
    line_number NUMBER NOT NULL,
    call_id VARCHAR2(128 CHAR) NOT NULL,
    subscriber_id VARCHAR2(128 CHAR) NOT NULL,
    start_time TIMESTAMP(6) NOT NULL,
    duration_sec NUMBER(18) NOT NULL,
    cost NUMBER(28,9) NOT NULL,
    status VARCHAR2(9) NOT NULL CHECK (status IN ('completed', 'failed')),
    created TIMESTAMP(6) DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
    updated TIMESTAMP(6) DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
    PRIMARY KEY (attempt_id, line_number)
)
/
CREATE TABLE partner_etl_rejections (
    attempt_id NUMBER NOT NULL REFERENCES partner_etl_attempts(id),
    line_number NUMBER NOT NULL,
    call_id VARCHAR2(128 CHAR),
    reason VARCHAR2(48) NOT NULL,
    created TIMESTAMP(6) DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
    updated TIMESTAMP(6) DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
    PRIMARY KEY (attempt_id, line_number, reason)
)
/
CREATE TABLE partner_calls (
    id NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    partner_id VARCHAR2(64 CHAR) NOT NULL REFERENCES partner_etl_partners(partner_id),
    call_id VARCHAR2(128 CHAR) NOT NULL,
    subscriber_id VARCHAR2(128 CHAR) NOT NULL,
    start_time TIMESTAMP(6) NOT NULL,
    duration_sec NUMBER(18) NOT NULL,
    cost NUMBER(28,9) NOT NULL,
    status VARCHAR2(9) NOT NULL CHECK (status IN ('completed', 'failed')),
    source_file CHAR(32) NOT NULL REFERENCES partner_etl_files(file_id),
    source_received_at TIMESTAMP(6) NOT NULL,
    created TIMESTAMP(6) DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
    updated TIMESTAMP(6) DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
    UNIQUE (partner_id, call_id)
)
/
CREATE INDEX partner_calls_period ON partner_calls (partner_id, status, start_time, id)
/
CREATE INDEX partner_calls_subscriber ON partner_calls (partner_id, subscriber_id, start_time, id)
/
CREATE TABLE partner_call_history (
    id NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    call_row_id NUMBER NOT NULL REFERENCES partner_calls(id),
    source_file CHAR(32) NOT NULL REFERENCES partner_etl_files(file_id),
    start_time TIMESTAMP(6) NOT NULL,
    previous_values CLOB NOT NULL CHECK (previous_values IS JSON),
    new_values CLOB NOT NULL CHECK (new_values IS JSON),
    edited TIMESTAMP(6) DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
    created TIMESTAMP(6) DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
    updated TIMESTAMP(6) DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL
)
/
CREATE INDEX partner_history_period ON partner_call_history (call_row_id, start_time, id)
/
CREATE GLOBAL TEMPORARY TABLE partner_etl_stage_rows (
    line_number NUMBER PRIMARY KEY,
    call_id VARCHAR2(128 CHAR) NOT NULL,
    subscriber_id VARCHAR2(128 CHAR) NOT NULL,
    start_time TIMESTAMP(6) NOT NULL,
    duration_sec NUMBER(18) NOT NULL,
    cost NUMBER(28,9) NOT NULL,
    status VARCHAR2(9) NOT NULL CHECK (status IN ('completed', 'failed')),
    created TIMESTAMP(6) DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
    updated TIMESTAMP(6) DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL
) ON COMMIT DELETE ROWS
/
CREATE GLOBAL TEMPORARY TABLE partner_etl_stage_rejected (
    line_number NUMBER NOT NULL,
    call_id VARCHAR2(128 CHAR),
    reason VARCHAR2(48) NOT NULL,
    created TIMESTAMP(6) DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
    updated TIMESTAMP(6) DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
    PRIMARY KEY (line_number, reason)
) ON COMMIT DELETE ROWS
