-- The application may do only what it does. It cannot remove documents, change who owns one or what its history takes, or
-- touch the record of the migrations.
DO $$
DECLARE
    -- The runtime role: <database>_r when the deployment controller provisioned the database (PRD 0031),
    -- otherwise <database>_runtime for a database the operator provisioned with provision-db.sh.
    runtime name := coalesce((SELECT rolname FROM pg_roles WHERE rolname = current_database() || '_r'),
                             current_database() || '_runtime');
BEGIN
    EXECUTE format('REVOKE ALL ON _sqlx_migrations, document, document_revision, document_history, document_mutation, document_grant,
        document_group_grant, document_star, document_comment, document_step, document_presence, document_collaborator FROM %1$I', runtime);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE (title, content, revision, updated_at, deleted_at, collaboration_version,
        collaboration_floor, changed_by, unkept, replaced) ON document TO %1$I', runtime);
    EXECUTE format('GRANT SELECT ON document_history TO %1$I', runtime);
    -- The previous release still inserts copies itself while the new one starts.
    EXECUTE format('GRANT SELECT, INSERT ON document_revision TO %1$I', runtime);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE (audit_delivered_at) ON document_mutation TO %1$I', runtime);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE (role), DELETE ON document_grant, document_group_grant TO %1$I', runtime);
    EXECUTE format('GRANT SELECT, INSERT, DELETE ON document_star, document_step TO %1$I', runtime);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE (data, version), DELETE ON document_comment TO %1$I', runtime);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE (version, anchor, head, expires_at, authorization_revision), DELETE
        ON document_presence TO %1$I', runtime);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE (last_seen), DELETE ON document_collaborator TO %1$I', runtime);
END $$;
