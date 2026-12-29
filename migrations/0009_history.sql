-- The newest state of a document is only in document. document_revision has the earlier ones that the history keeps.
ALTER TABLE document
    -- Who made the newest state. NULL is the owner, or a state from before this column, which has its own copy.
    ADD COLUMN changed_by uuid,
    -- The stored bytes of its copies in document_revision.
    ADD COLUMN history_bytes bigint NOT NULL DEFAULT 0;
UPDATE document d SET history_bytes=r.bytes FROM (
    SELECT organization,actor,document_id,sum(pg_column_size(content))::bigint AS bytes
    FROM document_revision GROUP BY organization,actor,document_id
) r WHERE (d.organization,d.actor,d.id)=(r.organization,r.actor,r.document_id);

CREATE VIEW document_history AS
    SELECT organization,actor,document_id,version,title,content,occurred_at,changed_by FROM document_revision
    UNION ALL
    SELECT organization,actor,id,revision,title,content,updated_at,coalesce(changed_by,actor) FROM document d
    WHERE NOT EXISTS (SELECT FROM document_revision r
        WHERE (r.organization,r.actor,r.document_id,r.version)=(d.organization,d.actor,d.id,d.revision));
