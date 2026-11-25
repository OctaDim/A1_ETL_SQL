SELECT target_version
FROM dba_registry_sqlpatch
WHERE status = :success_status AND patch_type = :patch_type AND action = :patch_action
ORDER BY action_time DESC
FETCH FIRST 1 ROW ONLY
