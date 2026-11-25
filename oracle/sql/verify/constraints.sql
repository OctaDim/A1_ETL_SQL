SELECT c.constraint_type, col.column_name, referenced.table_name, referenced_col.column_name,
       c.status, c.validated
FROM user_constraints c
JOIN user_cons_columns col ON col.constraint_name = c.constraint_name
LEFT JOIN user_constraints referenced ON referenced.constraint_name = c.r_constraint_name
LEFT JOIN user_cons_columns referenced_col
    ON referenced_col.constraint_name = referenced.constraint_name AND referenced_col.position = col.position
WHERE c.table_name = :table_name AND c.constraint_type IN ('P', 'U', 'R')
ORDER BY c.constraint_type, col.position, col.column_name
