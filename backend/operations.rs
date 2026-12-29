#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Lookup {
    id: Option<Uuid>,
    after: Option<Uuid>,
    revision: Option<i64>,
    history: Option<bool>,
    operation: Option<Operation>,
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Operation { Rename, Duplicate }

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Rename { title: String }

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DocumentInput<'a> {
    #[serde(borrow)]
    title: &'a RawValue,
    #[serde(borrow)]
    content: &'a RawValue,
    #[serde(borrow, default)]
    imported_comments: Option<&'a RawValue>,
    #[serde(default)]
    use_default_page: bool,
}

#[derive(sqlx::FromRow, Serialize)]
#[serde(rename_all = "camelCase")]
struct Summary {
    id: Uuid,
    title: String,
    revision: i64,
    created_at: chrono::DateTime<chrono::Utc>,
    updated_at: chrono::DateTime<chrono::Utc>,
}

#[derive(sqlx::FromRow, Serialize)]
#[serde(rename_all = "camelCase")]
struct Document {
    #[sqlx(flatten)]
    #[serde(flatten)]
    summary: Summary,
    #[serde(skip)]
    content: String,
    role: String,
    collaboration_version: i64,
}

fn single<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    let mut values = headers.get_all(name).iter();
    let value = values.next()?.to_str().ok()?;
    values.next().is_none().then_some(value)
}

fn json_result(status: StatusCode, value: Value) -> Response {
    let revision = value["revision"].as_i64();
    let mut response = (status, Json(value)).into_response();
    if let Some(revision) = revision {
        response.headers_mut().insert(header::ETAG,
            format!("\"{revision}\"").parse().expect("numeric revision header"));
    }
    response
}

/// An answer with a large part that is already JSON text. HEAD is an object with the other fields.
fn stored_result(head: Value, name: &str, content: String, permit: json::Permit) -> Result<Response, Fault> {
    let revision = head["revision"].as_i64();
    let mut head = serde_json::to_string(&head).map_err(|_| UNAVAILABLE)?;
    head.pop();
    if head.len() > 1 { head.push(','); }
    head.push_str(&format!("\"{name}\":"));
    let content = String::from_utf8(json::compact(content.into_bytes())).map_err(|_| UNAVAILABLE)?;
    let mut response = Response::new(json::answer([head, content, "}".into()], permit));
    response.headers_mut().insert(header::CONTENT_TYPE, header::HeaderValue::from_static("application/json"));
    if let Some(revision) = revision {
        response.headers_mut().insert(header::ETAG,
            format!("\"{revision}\"").parse().expect("numeric revision header"));
    }
    Ok(response)
}

/// The bytes of a stored content as text, 0 for none. Read before the memory is reserved, and that before the content.
async fn stored_size(db: &PgPool, organization: &str, id: Uuid, version: Option<i64>) -> Result<usize, Fault> {
    let size: Option<i32> = if let Some(version) = version {
        sqlx::query_scalar("SELECT octet_length(content::text) FROM document_history
            WHERE organization=$1 AND document_id=$2 AND version=$3").bind(organization).bind(id).bind(version)
    } else {
        sqlx::query_scalar("SELECT octet_length(content::text) FROM document WHERE organization=$1 AND id=$2")
            .bind(organization).bind(id)
    }.fetch_optional(db).await?;
    Ok(size.unwrap_or(0) as usize)
}

/// The memory to read a stored text: the row and the text.
const fn reading(size: usize) -> usize { size * 2 + 64 * 1024 }

/// For the compact tree of a stored text that is not loaded yet.
const PREVIOUS_TREE: usize = 64 * 1024 * 1024;

async fn list_or_open(app: &App, who: &Claims, query: Lookup) -> Result<Response, Fault> {
    if query.operation.is_some() { return Err(INVALID); }
    let db=&app.db;
    let decision=if let Some(id)=query.id {
        let mut connection=db.acquire().await?;
        groups::for_document(app,&mut connection,who,id).await?
    } else { groups::Decision::default() };
    let binding_scope = (&who.organization_id, who.sub);
    if query.history == Some(true) || query.revision.is_some() {
        let id = query.id.ok_or(INVALID)?;
        let role: Option<String> = sqlx::query_scalar("SELECT document_role($1,$2,$3)")
            .bind(binding_scope.0).bind(id).bind(binding_scope.1).fetch_one(db).await?;
        match role.as_deref() {
            Some("owner" | "editor") => {},
            Some(_) => return Err(DENIED),
            None => return Err(MISSING),
        }
    }
    if query.history == Some(true) {
        let id = query.id.filter(|_| query.after.is_none()).ok_or(INVALID)?;
        let before = query.revision.unwrap_or(i64::MAX);
        let known: bool = sqlx::query_scalar("SELECT EXISTS(SELECT FROM document
            WHERE organization=$1 AND id=$3 AND document_role($1,$3,$2,$4) IS NOT NULL)")
            .bind(binding_scope.0).bind(binding_scope.1).bind(id).bind(&decision.matched_group_ids).fetch_one(db).await?;
        if !known { return Err(MISSING); }
        let rows: Vec<(i64, chrono::DateTime<chrono::Utc>, Uuid)> = sqlx::query_as(
            "SELECT r.version,r.occurred_at,r.changed_by FROM document_history r
             JOIN document d ON (r.organization,r.actor,r.document_id)=(d.organization,d.actor,d.id)
             WHERE d.organization=$1 AND d.id=$3 AND document_role($1,$3,$2,$4) IN ('owner','editor') AND r.version<$5
             ORDER BY r.version DESC LIMIT 101")
            .bind(binding_scope.0).bind(binding_scope.1).bind(id).bind(&decision.matched_group_ids).bind(before).fetch_all(db).await?;
        let next = (rows.len() > 100).then(|| rows[99].0);
        let items: Vec<_> = rows.into_iter().take(100).map(|(version, date, author)| json!({"version":version,"createdAt":date,"actorId":author})).collect();
        return Ok(Json(json!({"items":items,"nextVersion":next})).into_response());
    }
    match (query.id, query.after, query.revision) {
        (None, after, None) => {
            let mut rows: Vec<Summary> = sqlx::query_as(
                "SELECT id,title,revision,created_at,updated_at FROM document
                 WHERE organization=$1 AND actor=$2 AND deleted_at IS NULL
                   AND ($3::uuid IS NULL OR id>$3) ORDER BY id LIMIT 51")
                .bind(binding_scope.0).bind(binding_scope.1).bind(after).fetch_all(db).await?;
            let next = (rows.len() > 50).then(|| rows[49].id);
            rows.truncate(50);
            Ok(Json(json!({"items":rows,"nextCursor":next})).into_response())
        }
        (Some(id), None, None) => {
            let mut memory = json::ANSWERS.reserve(Some(who.sub), reading(stored_size(db, binding_scope.0, id, None).await?)).await?;
            let mut doc: Document = sqlx::query_as(
                "SELECT id,title,revision,created_at,updated_at,content::text AS content,collaboration_version,document_role($1,$3,$2,$4) AS role FROM document
                 WHERE organization=$1 AND id=$3 AND document_role($1,$3,$2,$4) IS NOT NULL")
                .bind(binding_scope.0).bind(binding_scope.1).bind(id).bind(&decision.matched_group_ids).fetch_optional(db).await?.ok_or(MISSING)?;
            let content = std::mem::take(&mut doc.content);
            memory.keep(content.len());
            stored_result(json!(doc), "content", content, memory)
        }
        (Some(id), None, Some(version)) if version > 0 => {
            let size = stored_size(db, binding_scope.0, id, Some(version)).await?;
            let mut memory = json::ANSWERS.reserve(Some(who.sub), reading(size)).await?;
            let revision: (String, String, chrono::DateTime<chrono::Utc>, Uuid) = sqlx::query_as(
                "SELECT r.title,r.content::text,r.occurred_at,r.changed_by FROM document_history r
                 JOIN document d ON (r.organization,r.actor,r.document_id)=(d.organization,d.actor,d.id)
                 WHERE d.organization=$1 AND d.id=$3 AND document_role($1,$3,$2,$4) IN ('owner','editor') AND r.version=$5")
                .bind(binding_scope.0).bind(binding_scope.1).bind(id).bind(&decision.matched_group_ids).bind(version)
                .fetch_optional(db).await?.ok_or(MISSING)?;
            memory.keep(revision.1.len());
            stored_result(json!({"revision":version,"title":revision.0,"createdAt":revision.2,"actorId":revision.3}), "content", revision.1, memory)
        }
        _ => Err(INVALID),
    }
}

async fn retained_review_version(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>, organization: &str, id: Uuid, content: &str,
) -> Result<bool, Fault> {
    // The ordinary version-history window bounds exceptional attribution checks.
    sqlx::query_scalar("SELECT EXISTS (SELECT FROM (
        SELECT content FROM document_revision WHERE organization=$1 AND document_id=$2
        ORDER BY version DESC LIMIT 100
    ) revisions WHERE content=$3::text::jsonb)")
        .bind(organization).bind(id).bind(content).fetch_one(&mut **tx).await.map_err(Into::into)
}

/// Compares with a stored content within ALLOWED bytes for its tree. The first answer is whether the member may make this
/// change, the second whether the member may also take it back.
fn review_transitions(previous: &str, allowed: usize, next: &json::Tree, actor: Uuid) -> Result<(bool, bool), Fault> {
    if json::scan(previous.as_bytes(), &LIMITS)?.bytes > allowed { return Err(TOO_LARGE); }
    let previous = json::Tree::parse(previous.as_bytes())?;
    Ok((validation::review_transition(Some(&previous), next, actor), validation::review_transition(Some(next), &previous, actor)))
}

#[derive(Deserialize)]
#[serde(transparent)]
struct ImportedComments(#[serde(deserialize_with = "json::at_most::<_, _, 100>")] Vec<comments::ImportedComment>);

/// A title of 256 bytes, each as an escape of six, in quotes.
const MAX_TITLE_JSON: usize = 256 * 6 + 2;

fn valid_title(title: String) -> Result<String, Fault> {
    let title = title.trim();
    if title.is_empty() || title.len() > 256 || title.chars().any(char::is_control) {
        return Err(INVALID);
    }
    Ok(title.to_owned())
}

async fn mutate(app: &App, who: &Claims, method: Method, query: Lookup, headers: &HeaderMap, body: Bytes) -> Result<Response, Fault> {
    if query.after.is_some() || query.revision.is_some() || query.history.is_some() {
        return Err(INVALID);
    }
    let request = single(headers, "idempotency-key").and_then(|value| Uuid::parse_str(value).ok()).ok_or(INVALID)?;
    let (action, expected) = match (&method, query.id, &query.operation) {
        (&Method::POST, None, None) => ("create", None),
        (&Method::PUT | &Method::DELETE, Some(_), None)
        | (&Method::PUT, Some(_), Some(Operation::Rename))
        | (&Method::POST, Some(_), Some(Operation::Duplicate)) => {
            let revision = single(headers, "if-match").ok_or(REVISION)?
                .strip_prefix('"').and_then(|value| value.strip_suffix('"'))
                .and_then(|value| value.parse::<i64>().ok()).filter(|value| *value > 0).ok_or(INVALID)?;
            let action = match (&method, &query.operation) {
                (_, Some(Operation::Rename)) => "rename",
                (_, Some(Operation::Duplicate)) => "duplicate",
                (&Method::PUT, _) => "edit",
                _ => "delete",
            };
            (action, Some(revision))
        }
        _ => return Err(INVALID),
    };
    let mut rename = None;
    let source = query.id.unwrap_or_else(Uuid::new_v4);
    let mut _memory = None;
    let mut left = 0;
    let input = if matches!(action, "delete" | "duplicate") {
        if !body.is_empty() { return Err(INVALID); }
        None
    } else {
        if body.len() > MAX_CONTENT || !single(headers, "content-type").is_some_and(|v| v.split(';').next() == Some("application/json")) {
            return Err(INVALID);
        }
        if action == "rename" {
            if body.len() > 2 * MAX_TITLE_JSON { return Err(INVALID); }
            let input: Rename = serde_json::from_slice(&body).map_err(|_| INVALID)?;
            rename = Some(valid_title(input.title)?);
            None
        } else {
        // Nothing is copied before its memory is reserved.
        let size = json::scan(&body, &LIMITS)?;
        if size.written > MAX_CONTENT + 4096 { return Err(TOO_LARGE); }
        let input: DocumentInput = serde_json::from_slice(&body).map_err(|_| INVALID)?;
        if input.title.get().len() > MAX_TITLE_JSON { return Err(INVALID); }
        let title = valid_title(serde_json::from_str(input.title.get()).map_err(|_| INVALID)?)?;
        let content = input.content.get();
        // An image is decoded once. The content is written twice on its way to the database, comments are typed first.
        let own = size.bytes + content.len() * 3 + input.imported_comments.map_or(0, |comments| comments.get().len() * 3);
        let previous = if action == "edit" && validation::mentions_review(content) {
            reading(stored_size(&app.db, &who.organization_id, source, None).await?) + PREVIOUS_TREE
        } else { 0 };
        // The largest documents get all there is, and the loaded text is counted before its tree is built.
        let reserved = if own <= json::WORK.total() { (own + previous).min(json::WORK.total()) } else { own };
        _memory = Some(json::WORK.reserve(Some(who.sub), reserved).await?);
        left = reserved - own;
        let comments = input.imported_comments.map(|comments| serde_json::from_str::<ImportedComments>(comments.get()))
            .transpose().map_err(|_| INVALID)?.map_or_else(Vec::new, |comments| comments.0);
        let tree = json::Tree::parse(content.as_bytes())?;
        if (input.use_default_page && (action != "create" || !comments.is_empty())) || !validation::document(&tree) || (action != "create" && !comments.is_empty()) { return Err(INVALID); }
        Some((title, content, input.use_default_page, comments, tree))
        }
    };
    let scope = (&who.organization_id, who.sub);
    let mut hash = Sha256::new();
    hash.update(serde_json::to_vec(&(action, query.id, expected)).map_err(|_| INVALID)?);
    hash.update(&body);
    let digest = hash.finalize();
    let mut tx = app.db.begin().await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
        .bind(format!("{}/{}/{request}", scope.0, scope.1)).execute(&mut *tx).await?;
    let mut owner = who.sub;
    let mut current = None;
    if expected.is_some() {
        let (source_owner, revision, deleted): (Uuid, i64, bool) = sqlx::query_as(
            "SELECT actor,revision,deleted_at IS NOT NULL FROM document WHERE organization=$1 AND id=$2 FOR UPDATE")
            .bind(scope.0).bind(source).fetch_optional(&mut *tx).await?.ok_or(MISSING)?;
        // Re-evaluate after obtaining the row lock shared by grants and writes.
        let role = groups::access(app,&mut tx,who,source).await?;
        let role = if deleted && action == "delete" && source_owner == who.sub {
            "owner"
        } else {
            role.as_deref().ok_or(MISSING)?
        };
        if (action == "delete" && role != "owner") ||
            (matches!(action, "edit" | "rename") && !matches!(role, "owner" | "editor")) {
            return Err(DENIED);
        }
        current = Some((revision,deleted));
        if action != "duplicate" { owner = source_owner; }
    }
    let prior: Option<(Vec<u8>, i16, Value)> = sqlx::query_as(
        "SELECT request_digest,status,result FROM document_mutation WHERE organization=$1 AND actor=$2 AND request_id=$3")
        .bind(scope.0).bind(scope.1).bind(request).fetch_optional(&mut *tx).await?;
    if let Some((previous,status,response)) = prior {
        if previous.as_slice() != digest.as_slice() {
            return Err(REPLAY);
        }
        return Ok(json_result(StatusCode::from_u16(status as u16).map_err(|_| UNAVAILABLE)?, response));
    }
    if let Some((revision,deleted)) = current {
        if deleted { return Err(MISSING); }
        if Some(revision) != expected { return Err(STALE); }
    }
    let id = if action == "duplicate" { Uuid::new_v4() } else { source };
    let new_revision = match action {
        "create" | "duplicate" => 1,
        _ => expected.and_then(|n| n.checked_add(1)).ok_or(UNAVAILABLE)?,
    };
    match action {
        "create" => {
            let (title, content, default_page, comments, tree) = input.ok_or(INVALID)?;
            insert_document(&mut tx,who,id,&title,content,&tree,default_page,comments).await?;
        }
        "duplicate" => {
            has_room(&mut tx, who).await?;
            let title: String = sqlx::query_scalar("SELECT title FROM document WHERE organization=$1 AND id=$2")
                .bind(scope.0).bind(source).fetch_one(&mut *tx).await?;
            let mut title = format!("Copy of {title}");
            let end = title.floor_char_boundary(title.len().min(256));
            title.truncate(end);
            sqlx::query("INSERT INTO document (organization,actor,id,title,content)
                         SELECT $1,$2,$3,$4,content FROM document WHERE organization=$1 AND id=$5")
                .bind(scope.0).bind(owner).bind(id).bind(title).bind(source).execute(&mut *tx).await?;
        }
        "edit" => {
            let (title, content, _, _, tree) = input.ok_or(INVALID)?;
            if validation::mentions_review(content) {
                let previous: String = sqlx::query_scalar("SELECT content::text FROM document WHERE organization=$1 AND id=$2")
                    .bind(scope.0).bind(id).fetch_one(&mut *tx).await?;
                if !review_transitions(&previous, left.saturating_sub(previous.len()), &tree, who.sub)?.0 &&
                    // Authorized restoration may recover old review metadata exactly as recorded.
                    !retained_review_version(&mut tx, scope.0, id, content).await? { return Err(INVALID); }
            } else if !validation::review_transition(Some(&json::Tree::Null), &tree, who.sub) { return Err(INVALID); }
            drop(tree);
            keep_copy(&mut tx, who, id, true).await?;
            sqlx::query("UPDATE document SET title=$3,content=$4::text::jsonb,revision=$5,updated_at=clock_timestamp(),changed_by=$6,
                         collaboration_version=collaboration_version+1,collaboration_floor=collaboration_version+1
                         WHERE organization=$1 AND id=$2")
                .bind(scope.0).bind(id).bind(title).bind(content).bind(new_revision).bind(who.sub)
                .execute(&mut *tx).await?;
            sqlx::query("DELETE FROM document_step WHERE organization=$1 AND document_id=$2")
                .bind(scope.0).bind(id).execute(&mut *tx).await?;
        }
        "rename" => {
            keep_copy(&mut tx, who, id, false).await?;
            sqlx::query("UPDATE document SET title=$3,revision=$4,updated_at=clock_timestamp(),changed_by=$5 WHERE organization=$1 AND id=$2")
                .bind(scope.0).bind(id).bind(rename.ok_or(INVALID)?).bind(new_revision).bind(who.sub).execute(&mut *tx).await?;
        }
        "delete" => {
            sqlx::query("UPDATE document SET deleted_at=clock_timestamp() WHERE organization=$1 AND id=$2")
                .bind(scope.0).bind(id).execute(&mut *tx).await?;
        }
        _ => return Err(INVALID),
    }
    let (status, response) = if action == "delete" { (StatusCode::OK, json!({"deleted":true})) } else {
        let status = if matches!(action, "create" | "duplicate") { StatusCode::CREATED } else { StatusCode::OK };
        (status, json!({"id":id,"revision":new_revision}))
    };
    record(&mut tx,who,id,request,action,digest.as_slice(),status,&response).await?;
    tx.commit().await?;
    Ok(json_result(status, response))
}

async fn insert_document(tx: &mut sqlx::Transaction<'_,sqlx::Postgres>, who: &Claims,
    id: Uuid, title: &str, content: &str, tree: &json::Tree<'_>, default_page: bool, imported_comments: Vec<comments::ImportedComment>)
    -> Result<(),Fault>
{
    if !validation::review_transition(None,tree,who.sub) { return Err(INVALID); }
    has_room(tx, who).await?;
    let page = if default_page { settings::default_page(tx, who).await? } else { None };
    if let Some(page) = &page {
        let page = page.to_string();
        if !validation::page(&json::Tree::parse(page.as_bytes())?) { return Err(INVALID); }
    }
    sqlx::query("INSERT INTO document (organization,actor,id,title,content) VALUES ($1,$2,$3,$4,
                 CASE WHEN $6::jsonb IS NULL THEN $5::text::jsonb ELSE $5::text::jsonb ||
                     jsonb_build_object('attrs',coalesce($5::text::jsonb->'attrs','{}') || jsonb_build_object('page',$6::jsonb)) END)")
        .bind(&who.organization_id).bind(who.sub).bind(id).bind(title).bind(content).bind(page).execute(&mut **tx).await?;
    comments::insert_imported(tx,who,id,tree,imported_comments).await?;
    Ok(())
}

const GIB: i64 = 1 << 30;
/// Stored bytes, as PostgreSQL compresses them. Deleted documents count, because their content stays.
const DOCUMENT_STORAGE: i64 = 2 * GIB;
const MEMBER_STORAGE: i64 = 20 * GIB;

/// The seconds between two copies in the history. They grow with it, so that the limit is years away.
const fn copy_interval(history: i64) -> f64 {
    match history {
        ..0x400_0000 => 300.0,
        ..0x1000_0000 => 3600.0,
        ..GIB => 86_400.0,
        _ => 604_800.0,
    }
}

async fn stored_by(db: &mut sqlx::PgConnection, organization: &str, owner: Uuid) -> Result<i64, Fault> {
    Ok(sqlx::query_scalar("SELECT coalesce(sum(history_bytes+pg_column_size(content)),0)::bigint FROM document WHERE organization=$1 AND actor=$2")
        .bind(organization).bind(owner).fetch_one(db).await?)
}

/// Whether the member may store another document. Existing ones stay open for reading, editing and deletion.
async fn has_room(db: &mut sqlx::PgConnection, who: &Claims) -> Result<(), Fault> {
    if stored_by(db, &who.organization_id, who.sub).await? < MEMBER_STORAGE { Ok(()) } else { Err(FULL) }
}

/// Keeps the state that the next statement replaces in the history, when it is time for a copy or ALWAYS. The caller holds
/// the row lock. Beyond the storage limits the history gets no more copies, and edits go on.
async fn keep_copy(db: &mut sqlx::PgConnection, who: &Claims, id: Uuid, always: bool) -> Result<(), Fault> {
    let (owner, author, size, history, age): (Uuid, Uuid, i64, i64, Option<f64>) = sqlx::query_as(
        "SELECT actor,coalesce(changed_by,actor),pg_column_size(content)::bigint,history_bytes,
             (SELECT extract(epoch FROM clock_timestamp()-occurred_at)::float8 FROM document_revision r
              WHERE (r.organization,r.actor,r.document_id)=(d.organization,d.actor,d.id) ORDER BY version DESC LIMIT 1)
         FROM document d WHERE organization=$1 AND id=$2")
        .bind(&who.organization_id).bind(id).fetch_one(&mut *db).await?;
    // The work of different members stays apart sooner.
    let interval = copy_interval(history) / if author == who.sub { 1.0 } else { 5.0 };
    if !always && age.is_some_and(|age| age < interval) { return Ok(()); }
    if history + size > DOCUMENT_STORAGE || stored_by(db, &who.organization_id, owner).await? + size > MEMBER_STORAGE { return Ok(()); }
    // Changing back and forth adds no copies. Equal contents have equal sizes, which are known without reading them.
    sqlx::query("WITH copy AS (
            INSERT INTO document_revision (organization,actor,document_id,version,title,content,occurred_at,changed_by)
            SELECT organization,actor,id,revision,title,content,updated_at,coalesce(changed_by,actor) FROM document d
            WHERE organization=$1 AND id=$2 AND NOT EXISTS (SELECT FROM (
                SELECT title,content FROM document_revision r WHERE (r.organization,r.actor,r.document_id)=(d.organization,d.actor,d.id)
                ORDER BY version DESC LIMIT 100
            ) kept WHERE pg_column_size(kept.content)=pg_column_size(d.content) AND kept.title=d.title AND kept.content=d.content)
            ON CONFLICT DO NOTHING RETURNING pg_column_size(content) AS bytes
        ) UPDATE document SET history_bytes=history_bytes+copy.bytes FROM copy WHERE organization=$1 AND id=$2")
        .bind(&who.organization_id).bind(id).execute(db).await?;
    Ok(())
}

async fn record(db: &mut sqlx::PgConnection, who: &Claims, id: Uuid, request: Uuid,
    action: &str, digest: &[u8], status: StatusCode, result: &Value) -> Result<(),Fault>
{
    sqlx::query("INSERT INTO document_mutation (organization,actor,request_id,document_id,action,request_digest,status,result)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8)")
        .bind(&who.organization_id).bind(who.sub).bind(request).bind(id).bind(action).bind(digest)
        .bind(status.as_u16() as i16).bind(result).execute(db).await?;
    Ok(())
}

async fn documents(State(app): State<Arc<App>>, method: Method, headers: HeaderMap,
    query: Result<Query<Lookup>, axum::extract::rejection::QueryRejection>, body: Bytes) -> Result<Response, Fault>
{
    let who = actor(&app, &headers).await?;
    let Query(query) = query.map_err(|_| INVALID)?;
    if method == Method::GET {
        list_or_open(&app, &who, query).await
    } else {
        mutate(&app, &who, method, query, &headers, body).await
    }
}
