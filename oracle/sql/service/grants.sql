GRANT EXECUTE ON count_prefixed_tables TO etl_api
/
GRANT EXECUTE ON register_partner_file TO etl_api, etl_worker
/
GRANT SELECT ON partner_etl_partners TO etl_worker
/
GRANT SELECT ON partner_etl_files TO etl_api, etl_worker
/
GRANT UPDATE ON partner_etl_files TO etl_worker
/
GRANT SELECT ON partner_etl_attempts TO etl_api, etl_worker
/
GRANT INSERT, UPDATE ON partner_etl_attempts TO etl_worker
/
GRANT SELECT ON partner_etl_accepted TO etl_api
/
GRANT INSERT ON partner_etl_accepted TO etl_worker
/
GRANT SELECT ON partner_etl_rejections TO etl_api
/
GRANT INSERT ON partner_etl_rejections TO etl_worker
/
GRANT SELECT ON partner_calls TO etl_api, etl_worker
/
GRANT INSERT, UPDATE ON partner_calls TO etl_worker
/
GRANT SELECT ON partner_call_history TO etl_api
/
GRANT INSERT ON partner_call_history TO etl_worker
/
GRANT SELECT ON partner_etl_accepted TO etl_worker
/
GRANT INSERT, SELECT ON partner_etl_stage_rows TO etl_worker
/
GRANT INSERT, SELECT ON partner_etl_stage_rejected TO etl_worker
