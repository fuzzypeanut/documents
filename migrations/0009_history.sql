-- The newest state of a document is only in document. document_revision has the earlier ones that the history keeps.
ALTER TABLE document
    -- Who made the newest state. NULL is the owner, or a state from before this column, which has its own copy.
    ADD COLUMN changed_by uuid,
    -- The members with edits since the last copy.
    ADD COLUMN unkept uuid[] NOT NULL DEFAULT '{}',
    -- The positions that edits replaced since the last copy.
    ADD COLUMN replaced bigint NOT NULL DEFAULT 0,
    -- The stored bytes of its copies of each kind.
    ADD COLUMN history_bytes bigint[] NOT NULL DEFAULT '{0,0,0}';
ALTER TABLE document_revision
    -- 1: after an interval. 2: before a member changes the work of another one. 3: before a large change.
    ADD COLUMN kind smallint NOT NULL DEFAULT 1 CHECK (kind BETWEEN 1 AND 3),
    ADD COLUMN kept_at timestamptz NOT NULL DEFAULT now();
UPDATE document d SET history_bytes[1]=r.bytes FROM (
    SELECT organization,actor,document_id,sum(pg_column_size(content))::bigint AS bytes
    FROM document_revision GROUP BY organization,actor,document_id
) r WHERE (d.organization,d.actor,d.id)=(r.organization,r.actor,r.document_id);

CREATE VIEW document_history AS
    SELECT organization,actor,document_id,version,title,content,occurred_at,changed_by FROM document_revision
    UNION ALL
    SELECT organization,actor,id,revision,title,content,updated_at,coalesce(changed_by,actor) FROM document d
    WHERE NOT EXISTS (SELECT FROM document_revision r
        WHERE (r.organization,r.actor,r.document_id,r.version)=(d.organization,d.actor,d.id,d.revision));

-- The bytes for each kind of copies of a document: 1 GiB, or a quarter of what the copies of its owner have left of 20 GiB.
-- So no document takes the last part, and every one has at least 64 MiB, more than two of the largest copies.
CREATE FUNCTION history_share(tenant text, target uuid) RETURNS bigint LANGUAGE sql STABLE AS $$
    SELECT greatest(67108864, least(1073741824, (21474836480 -
        (SELECT sum(o.history_bytes[1]+o.history_bytes[2]+o.history_bytes[3]) FROM document o
         WHERE (o.organization,o.actor)=(d.organization,d.actor))) / 4))::bigint
    FROM document d WHERE d.organization=tenant AND d.id=target
$$;

-- Copies the newest state of a document into its history and returns whether the history has it. The application itself
-- may not delete copies. Here the oldest copy gives way to a new one of the same kind, and one from before a large change
-- only after 30 days. So no member can push out the history with many large changes, and it never stops. A new copy removes
-- no more than it needs, so an earlier, larger history is not cut down.
CREATE FUNCTION keep_document(tenant text, target uuid, reason smallint) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    d record;
    surplus bigint;
    last bigint;
    freed bigint := 0;
BEGIN
    SELECT actor,revision,title,content,pg_column_size(content)::bigint AS bytes,
           history_bytes[reason] AS used
      INTO d FROM document WHERE organization=tenant AND id=target AND deleted_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN RETURN false; END IF;
    -- Changing back and forth adds no copies. Equal contents have equal sizes, which are known without reading them.
    IF EXISTS (SELECT FROM (
            SELECT version,title,content FROM document_revision
            WHERE organization=tenant AND actor=d.actor AND document_id=target ORDER BY version DESC LIMIT 100
        ) r WHERE r.version=d.revision OR (pg_column_size(r.content)=d.bytes AND r.title=d.title AND r.content=d.content)) THEN
        UPDATE document SET unkept='{}',replaced=0 WHERE organization=tenant AND id=target;
        RETURN true;
    END IF;
    surplus := least(d.bytes, d.used + d.bytes - history_share(tenant, target));
    IF surplus > 0 THEN
        SELECT o.version INTO last FROM (
            SELECT version,sum(pg_column_size(content)) OVER (ORDER BY version) AS bytes FROM document_revision
            WHERE organization=tenant AND actor=d.actor AND document_id=target AND kind=reason
              AND (kind < 3 OR kept_at < now() - interval '30 days')
        ) o WHERE o.bytes >= surplus ORDER BY o.version LIMIT 1;
        IF last IS NULL THEN RETURN false; END IF;
        WITH gone AS (
            DELETE FROM document_revision
            WHERE organization=tenant AND actor=d.actor AND document_id=target AND kind=reason
              AND (kind < 3 OR kept_at < now() - interval '30 days') AND version <= last
            RETURNING pg_column_size(content) AS bytes
        ) SELECT sum(bytes) INTO freed FROM gone;
    END IF;
    INSERT INTO document_revision (organization,actor,document_id,version,title,content,occurred_at,changed_by,kind)
        SELECT organization,actor,id,revision,title,content,updated_at,coalesce(changed_by,actor),reason
        FROM document WHERE organization=tenant AND id=target;
    UPDATE document SET unkept='{}',replaced=0,history_bytes[reason]=d.used+d.bytes-freed WHERE organization=tenant AND id=target;
    RETURN true;
END $$;

DO $$
DECLARE
    -- The runtime role: <database>_r when the deployment controller provisioned the database (PRD 0031),
    -- otherwise <database>_runtime for a database the operator provisioned with provision-db.sh.
    runtime name := coalesce((SELECT rolname FROM pg_roles WHERE rolname = current_database() || '_r'),
                             current_database() || '_runtime');
BEGIN
    REVOKE ALL ON FUNCTION keep_document(text, uuid, smallint) FROM PUBLIC;
    EXECUTE format('GRANT EXECUTE ON FUNCTION keep_document(text, uuid, smallint) TO %1$I', runtime);
END $$;
