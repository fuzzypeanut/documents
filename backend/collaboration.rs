use super::*;
use axum::extract::Path as RoutePath;
use std::time::{Duration, Instant};

// Matches SCHEMA_VERSION in src/model/document.ts. The step authority test compares them.
const SCHEMA_VERSION: i64 = 2;
const MAX_STEPS: usize = 32;
const RETAINED_STEPS: i64 = 2048;
const MAX_STEP_BYTES: usize = 4_000_000;
/// Two pushes are applied at once, and one member has at most one of these places. Several members typing at once queue here
/// briefly. Refusing at once made their editors show Offline and back off.
static APPLYING: json::Budget = json::Budget::new(2 * PLACE);
const PLACE: usize = 1024;

const RESYNC: Fault = Fault(StatusCode::CONFLICT, "COLLABORATION_RESET",
    "The shared document changed beyond retained editing history.");
const OUTDATED: Fault = Fault(StatusCode::CONFLICT, "EDITOR_OUTDATED",
    "Documents was updated. Reload the page to continue editing.");

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Cursor { version: i64 }

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct Push<'a> {
    version: i64, client_id: Uuid,
    #[serde(borrow, deserialize_with = "json::at_most::<_, _, MAX_STEPS>")]
    steps: Vec<&'a RawValue>,
    schema_version: Option<i64>,
    /// The first part of an edit that removes pictures and does not fit in one request. The history keeps the state before it.
    #[serde(default)]
    keep: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct Presence {
    version: i64, client_id: Uuid, anchor: i32, head: i32,
}

#[derive(sqlx::FromRow)]
struct StateRow {
    revision: i64, collaboration_version: i64, collaboration_floor: i64,
}

const MIB: usize = 1024 * 1024;

/// The memory that the editor's own step code gets for BYTES of document and steps.
fn engine_memory(bytes: usize) -> usize { (16 * MIB + bytes * 64).min(96 * MIB) }

/// The engine beside the stored text, the steps and the result, and afterwards the compact trees instead of the engine.
fn apply_memory(bytes: usize) -> usize { (engine_memory(bytes) + bytes * 3).min(json::WORK.total()) }

/// How many positions the steps replace together, and whether that is a large change, or one from the start of the document
/// as restoring a version is. The history then keeps what was there. The engine takes every number that JavaScript has, and
/// the last of a repeated key. So a step that cannot be read here in the same way counts as large.
fn replaced(steps: &[&RawValue]) -> (i64, bool) {
    #[derive(Deserialize)]
    struct Range { #[serde(default)] from: f64, #[serde(default)] to: f64 }
    let (mut positions, mut large) = (0.0, false);
    for step in steps {
        match serde_json::from_str::<Range>(step.get()) {
            Ok(Range { from, to }) => {
                positions += (to - from).max(0.0);
                large |= from < 1.0 && to > 0.0;
            }
            Err(_) => large = true,
        }
    }
    (positions.min(MAX_CONTENT as f64) as i64, large || positions >= MUCH as f64)
}

/// The new content, whether content of another application was put in or renewed, and what `review_transitions` says.
fn apply(content: &str, steps: &str, actor: Uuid) -> Result<(String, bool, (bool, bool)), Fault> {
    let (result, brought) = run_steps(content, steps)?;
    if result.len() > MAX_CONTENT { return Err(INVALID); }
    let bytes = content.len() + steps.len();
    let free = apply_memory(bytes).checked_sub(bytes + result.len()).ok_or(TOO_LARGE)?;
    let taken = json::scan(result.as_bytes(), &LIMITS)?.bytes;
    if taken > free { return Err(TOO_LARGE); }
    let value = json::Tree::parse(result.as_bytes())?;
    if !validation::document(&value) { return Err(INVALID); }
    let review = if validation::mentions_review(&result) {
        review_transitions(content, free - taken, &value, actor)?
    } else {
        let valid = validation::review_transition(Some(&json::Tree::Null), &value, actor);
        drop(value);
        (valid, !validation::mentions_review(content) ||
            review_transitions(content, free, &json::Tree::Null, actor).is_ok_and(|(_, undo)| undo))
    };
    Ok((result, brought, review))
}

fn run_steps(content: &str, steps: &str) -> Result<(String, bool), Fault> {
    let deadline = Instant::now() + Duration::from_millis(700);
    let runtime = rquickjs::Runtime::new().map_err(|_| UNAVAILABLE)?;
    runtime.set_memory_limit(engine_memory(content.len() + steps.len()));
    runtime.set_max_stack_size(512 * 1024);
    runtime.set_interrupt_handler(Some(Box::new(move || Instant::now() >= deadline)));
    let context = rquickjs::Context::full(&runtime).map_err(|_| UNAVAILABLE)?;
    context.with(|ctx| -> rquickjs::Result<(String, bool)> {
        ctx.eval::<(), _>(include_str!("authority.js"))?;
        let apply: rquickjs::Function = ctx.globals().get("applyDocumentSteps")?;
        Ok((apply.call((content, steps))?, ctx.globals().get("broughtContent")?))
    }).map_err(|_| INVALID)
}

pub(super) async fn pull(
    State(app): State<Arc<App>>, RoutePath(id): RoutePath<Uuid>, headers: HeaderMap,
    Query(cursor): Query<Cursor>,
) -> Result<Response, Fault> {
    let who = actor(&app, &headers).await?;
    if cursor.version < 0 { return Err(INVALID); }
    let decision=groups::decide(&app,&who,id).await?;
    let mut tx = app.db.begin().await?;
    // Keep the permission and version observations consistent with the returned steps.
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        .execute(&mut *tx).await?;
    let tenant = &who.organization_id;
    let (version, floor, revision, title, role): (i64, i64, i64, String, Option<String>) =
        sqlx::query_as("SELECT collaboration_version,collaboration_floor,revision,title,document_role($1,$2,$3,$4)
                        FROM document WHERE organization=$1 AND id=$2 AND deleted_at IS NULL")
            .bind(tenant).bind(id).bind(who.sub).bind(&decision.matched_group_ids).fetch_optional(&mut *tx).await?.ok_or(MISSING)?;
    let role = role.ok_or(MISSING)?;
    if cursor.version < floor || cursor.version > version { return Err(RESYNC); }
    let size: i64 = if cursor.version == version { 0 } else {
        sqlx::query_scalar("SELECT coalesce(sum(octet_length(step::text)),0)::bigint FROM (SELECT step FROM document_step
            WHERE organization=$1 AND document_id=$2 AND version>$3 ORDER BY version LIMIT 32) candidates")
            .bind(tenant).bind(id).bind(cursor.version).fetch_one(&mut *tx).await?
    };
    // The rows, their texts and the joined text.
    let memory = json::ANSWERS.reserve_now(Some(who.sub), size.min(5_000_000) as usize * 3).await?;
    let rows: Vec<(String, Uuid)> = sqlx::query_as(
        "SELECT step::text,client_id FROM (
           SELECT step,client_id,version,sum(octet_length(step::text)) OVER (ORDER BY version) AS bytes FROM (
             SELECT step,client_id,version FROM document_step WHERE organization=$1 AND document_id=$2 AND version>$3
             ORDER BY version LIMIT 32
           ) candidates
         ) bounded WHERE bytes<=5000000 ORDER BY version",
    ).bind(tenant).bind(id).bind(cursor.version).fetch_all(&mut *tx).await?;
    if cursor.version < version && rows.is_empty() { return Err(RESYNC); }
    let (steps, client_ids): (Vec<_>, Vec<_>) = rows.into_iter().unzip();
    let presence: Vec<(Uuid, Uuid, i32, i32)> = sqlx::query_as(
        "SELECT p.client_id,p.actor,p.anchor,p.head FROM document_presence p
         WHERE p.organization=$1 AND p.document_id=$2 AND p.version=$3 AND p.expires_at>now()
         AND (document_role($1,$2,p.actor) IN ('owner','editor') OR
               (p.authorization_revision=$4 AND EXISTS (SELECT FROM document_group_grant
                   WHERE organization=$1 AND document_id=$2 AND role='editor')))
         ORDER BY p.client_id LIMIT 50",
    ).bind(tenant).bind(id).bind(version).bind(decision.policy_revision).fetch_all(&mut *tx).await?;
    tx.commit().await?;
    let presence: Vec<_> = presence.into_iter().map(|(client,actor,anchor,head)|
        json!({"clientId":client,"user":{"id":actor,"name":"Collaborator"},"anchor":anchor,"head":head})).collect();
    let mut answer = stored_result(json!({"clientIDs":client_ids,"version":version,"revision":revision,"title":title,
        "role":role,"presence":presence,"schemaVersion":SCHEMA_VERSION}), "steps", format!("[{}]", steps.join(",")), memory)?;
    answer.headers_mut().remove(header::ETAG);
    Ok(answer)
}

pub(super) async fn push(
    State(app): State<Arc<App>>, RoutePath(id): RoutePath<Uuid>, headers: HeaderMap, body: Bytes,
) -> Result<Json<Value>, Fault> {
    let who = actor(&app, &headers).await?;
    if body.len() > MAX_STEP_BYTES { return Err(INVALID); }
    if json::scan(&body, &LIMITS)?.written > MAX_STEP_BYTES { return Err(INVALID); }
    let push: Push = serde_json::from_slice(&body).map_err(|_| INVALID)?;
    if push.version < 0 || push.client_id.is_nil() || push.steps.is_empty() {
        return Err(INVALID);
    }
    // An editor from another release drops the attributes it does not know, and pending decisions with them.
    if push.schema_version != Some(SCHEMA_VERSION) { return Err(OUTDATED); }
    let request = single(&headers,"idempotency-key").and_then(|v| Uuid::parse_str(v).ok()).ok_or(INVALID)?;
    let tenant = &who.organization_id;
    let size = stored_size(&app.db, tenant, id, None).await?;
    let mut memory = json::WORK.reserve(Some(who.sub), apply_memory(size + body.len())).await?;
    let groups=groups::decide(&app,&who,id).await?;
    // Before the place for applying, so that smaller edits of others need not wait.
    let _turn = json::turn(size + body.len()).await?;
    let permit = APPLYING.reserve(Some(who.sub), PLACE).await?;
    let mut tx = app.db.begin().await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
        .bind(format!("{tenant}/{}/{request}",who.sub)).execute(&mut *tx).await?;
    let row: StateRow = sqlx::query_as(
        "SELECT revision,collaboration_version,collaboration_floor FROM document
         WHERE organization=$1 AND id=$2 AND deleted_at IS NULL FOR UPDATE")
        .bind(tenant).bind(id).fetch_optional(&mut *tx).await?.ok_or(MISSING)?;
    let role=groups::role(&mut tx,&who,id,&groups).await?;
    match role.as_deref() {
        Some("owner" | "editor") => {},
        Some(_) => return Err(DENIED),
        None => return Err(MISSING),
    }
    let mut hash = Sha256::new();
    hash.update(b"collaboration");
    hash.update(id.as_bytes());
    hash.update(&body);
    let digest = hash.finalize();
    let prior: Option<(Vec<u8>,Value)> = sqlx::query_as(
        "SELECT request_digest,result FROM document_mutation WHERE organization=$1 AND actor=$2 AND request_id=$3")
        .bind(tenant).bind(who.sub).bind(request).fetch_optional(&mut *tx).await?;
    if let Some((previous,result)) = prior {
        if previous.as_slice() != digest.as_slice() { return Err(REPLAY); }
        return Ok(Json(result));
    }
    if push.version < row.collaboration_floor || push.version > row.collaboration_version { return Err(RESYNC); }
    if push.version != row.collaboration_version { return Ok(Json(json!({"accepted":false}))); }
    // A client ID belongs to a specific actor; otherwise a peer could forge confirmations.
    let client_actor: Option<Uuid> = sqlx::query_scalar(
        "INSERT INTO document_collaborator (organization,document_id,client_id,actor) VALUES ($1,$2,$3,$4)
         ON CONFLICT (organization,document_id,client_id) DO UPDATE SET last_seen=now()
         WHERE document_collaborator.actor=excluded.actor RETURNING actor",
    ).bind(tenant).bind(id).bind(push.client_id).bind(who.sub).fetch_optional(&mut *tx).await?;
    if client_actor.is_none() { return Err(DENIED); }
    let content: String = sqlx::query_scalar("SELECT content::text FROM document WHERE organization=$1 AND id=$2")
        .bind(tenant).bind(id).fetch_one(&mut *tx).await?;
    // It grew since its memory was reserved. The editor sends the same request again.
    if content.len() > size { return Err(UNAVAILABLE); }
    let (count, author, (replaced, large)) = (push.steps.len() as i64, who.sub, replaced(&push.steps));
    let large = large || push.keep;
    let steps = format!("[{}]", push.steps.iter().map(|step| step.get()).collect::<Vec<_>>().join(","));
    let ((content, brought, (review_valid, review_undo)), steps) = tokio::task::spawn_blocking(move ||
        apply(&content, &steps, author).map(|result| (result, steps))).await.map_err(|_| UNAVAILABLE)??;
    let action = if brought { "insert_content" } else { "collaborate" };
    // Each text is written twice on its way to the database.
    memory.keep((content.len() + steps.len()) * 3);
    if !review_valid && !retained_review_version(&mut tx, tenant, id, &content).await? { return Err(INVALID); }
    drop(permit);
    let version = row.collaboration_version.checked_add(count).ok_or(UNAVAILABLE)?;
    let revision = row.revision.checked_add(1).ok_or(UNAVAILABLE)?;
    let floor = row.collaboration_floor.max(version.saturating_sub(RETAINED_STEPS));
    // Taking a decision back is only possible to a state that the history has.
    let kept = keep_copy(&mut tx, &who, id, replaced, large || !review_undo).await?;
    sqlx::query("UPDATE document SET content=$3::text::jsonb,revision=$4,collaboration_version=$5,collaboration_floor=$6,
                 updated_at=clock_timestamp(),changed_by=$7,unkept=array_append(array_remove(unkept,$7),$7),
                 replaced=least(replaced+$8,1000000) WHERE organization=$1 AND id=$2")
        .bind(tenant).bind(id).bind(&content).bind(revision).bind(version).bind(floor).bind(who.sub)
        .bind(if kept { 0 } else { replaced }).execute(&mut *tx).await?;
    sqlx::query("INSERT INTO document_step (organization,document_id,version,client_id,step)
                 SELECT $1,$2,$3+ordinality,$4,step FROM jsonb_array_elements($5::text::jsonb) WITH ORDINALITY AS rows(step,ordinality)")
        .bind(tenant).bind(id).bind(push.version).bind(push.client_id).bind(&steps).execute(&mut *tx).await?;
    let size_floor: i64 = sqlx::query_scalar(
        "SELECT coalesce(max(version) FILTER (WHERE used>16777216),0) FROM (
           SELECT version,sum(pg_column_size(step)) OVER (ORDER BY version DESC) AS used
           FROM document_step WHERE organization=$1 AND document_id=$2 AND version>$3
         ) retained")
        .bind(tenant).bind(id).bind(floor).fetch_one(&mut *tx).await?;
    let floor = floor.max(size_floor);
    if size_floor > 0 {
        sqlx::query("UPDATE document SET collaboration_floor=$3 WHERE organization=$1 AND id=$2")
            .bind(tenant).bind(id).bind(floor).execute(&mut *tx).await?;
    }
    sqlx::query("DELETE FROM document_step WHERE organization=$1 AND document_id=$2 AND version <= $3")
        .bind(tenant).bind(id).bind(floor).execute(&mut *tx).await?;
    sqlx::query("DELETE FROM document_collaborator c WHERE organization=$1 AND document_id=$2
                 AND last_seen<now()-interval '1 day' AND NOT EXISTS(
                   SELECT FROM document_step s WHERE (s.organization,s.document_id,s.client_id)=(c.organization,c.document_id,c.client_id))")
        .bind(tenant).bind(id).execute(&mut *tx).await?;
    let result = json!({"accepted":true,"version":version,"revision":revision});
    sqlx::query("INSERT INTO document_mutation (organization,actor,request_id,document_id,action,request_digest,status,result)
                 VALUES ($1,$2,$3,$4,$7,$5,200,$6)")
        .bind(tenant).bind(who.sub).bind(request).bind(id).bind(digest.as_slice()).bind(&result).bind(action)
        .execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(Json(result))
}

pub(super) async fn presence(
    State(app): State<Arc<App>>, RoutePath(id): RoutePath<Uuid>, headers: HeaderMap,
    Json(presence): Json<Presence>,
) -> Result<Json<Value>, Fault> {
    let who = actor(&app, &headers).await?;
    if presence.client_id.is_nil() || presence.version < 0 ||
        !(0..=MAX_CONTENT as i32).contains(&presence.anchor) || !(0..=MAX_CONTENT as i32).contains(&presence.head) {
        return Err(INVALID);
    }
    let tenant = &who.organization_id;
    let decision=groups::decide(&app,&who,id).await?;
    let mut tx = app.db.begin().await?;
    let version: i64 = sqlx::query_scalar(
        "SELECT collaboration_version FROM document WHERE organization=$1 AND id=$2 AND deleted_at IS NULL FOR UPDATE")
        .bind(tenant).bind(id).fetch_optional(&mut *tx).await?.ok_or(MISSING)?;
    let role=groups::role(&mut tx,&who,id,&decision).await?;
    match role.as_deref() {
        Some("owner" | "editor") => {},
        Some(_) => return Err(DENIED),
        None => return Err(MISSING),
    }
    if version != presence.version { return Ok(Json(json!({"published":false}))); }
    sqlx::query("DELETE FROM document_presence WHERE organization=$1 AND document_id=$2 AND expires_at<=now()")
        .bind(tenant).bind(id).execute(&mut *tx).await?;
    sqlx::query(
        "INSERT INTO document_presence (organization,document_id,client_id,actor,version,anchor,head,expires_at,authorization_revision)
         SELECT $1,$2,$3,$4,$5,$6,$7,now()+interval '3 seconds',$8
         WHERE (SELECT count(*) FROM document_presence WHERE organization=$1 AND document_id=$2)<50
            OR EXISTS(SELECT 1 FROM document_presence WHERE organization=$1 AND document_id=$2 AND client_id=$3)
         ON CONFLICT (organization,document_id,client_id) DO UPDATE SET
            version=excluded.version,anchor=excluded.anchor,head=excluded.head,expires_at=excluded.expires_at,authorization_revision=excluded.authorization_revision
         WHERE document_presence.actor=excluded.actor",
    ).bind(tenant).bind(id).bind(presence.client_id).bind(who.sub).bind(version)
        .bind(presence.anchor).bind(presence.head).bind(decision.policy_revision).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(Json(json!({"published":true})))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn content_of_other_applications_is_noticed() {
        let element = |alt: &str| format!(r#"{{"type":"inserted_content","attrs":{{"provider":"org.example.sheets","source":"Sheets","reference":"a-1","live":true,"alt":"{alt}"}}}}"#);
        let old = format!(r#"{{"type":"doc","content":[{}, {{"type":"paragraph"}}]}}"#, element("Costs"));
        let insert = |node: &str| format!(r#"[{{"stepType":"replace","from":1,"to":1,"slice":{{"content":[{node}]}}}}]"#);
        let brought = |steps: &str| run_steps(&old, steps).ok().expect("valid steps").1;
        assert!(brought(&insert(&element("Prices"))));
        // The name of the type can be written with an escape, and one step can change one value.
        let escaped = format!("inserted{}{}content", char::from(92), "u005f");
        assert!(brought(&insert(&element("Prices").replace("inserted_content", &escaped))));
        assert!(brought(r#"[{"stepType":"attr","pos":0,"attr":"reference","value":"b-2"}]"#));
        // Other edits, a copy, and the same without the element.
        assert!(!brought(r#"[{"stepType":"replace","from":2,"to":2,"slice":{"content":[{"type":"text","text":"inserted_content"}]}}]"#));
        assert!(!brought(&insert(&element("Costs"))));
        assert!(!brought(r#"[{"stepType":"replace","from":0,"to":1}]"#));
    }

    #[tokio::test]
    async fn one_member_leaves_a_place_for_the_pushes_of_others() {
        let (one, other) = (Uuid::from_u128(1), Uuid::from_u128(2));
        let place = |member| APPLYING.reserve(Some(member), PLACE);
        let first = place(one).await.unwrap();
        assert!(APPLYING.reserve_now(Some(one), PLACE).await.is_err());
        let second = APPLYING.reserve_now(Some(other), PLACE).await.unwrap();
        // The next push of the same member waits until the first one is done.
        let (waited, ()) = tokio::join!(place(one), async {
            tokio::time::sleep(Duration::from_millis(20)).await;
            drop(first);
        });
        assert!(waited.is_ok());
        drop(second);
    }

    #[test]
    fn a_push_is_large_when_its_steps_are_together_or_cannot_be_read() {
        let count = |steps: &[&str]| {
            let steps: Vec<_> = steps.iter().map(|step| RawValue::from_string(step.to_string()).unwrap()).collect();
            replaced(&steps.iter().map(AsRef::as_ref).collect::<Vec<_>>())
        };
        assert_eq!(count(&[r#"{"from":5,"to":604}"#, r#"{"from":5,"to":405}"#]), (999, false));
        assert_eq!(count(&[r#"{"from":5,"to":605}"#, r#"{"from":5,"to":405}"#]), (1000, true));
        assert_eq!(count(&[r#"{"from":0,"to":3}"#]), (3, true));
        assert_eq!(count(&[r#"{"from":0,"to":0}"#, r#"{"stepType":"other"}"#]), (0, false));
        for step in [r#"{"from":1,"to":3001.0}"#, r#"{"from":1,"to":3e3}"#, r#"{"from":1,"to":2,"to":3001}"#, r#"{"from":1,"to":"3001"}"#] {
            assert!(count(&[step]).1, "{step}");
        }
    }

    #[test]
    fn a_step_applies_to_dense_documents_within_the_memory_for_their_size() {
        let step = r#"[{"stepType":"replace","from":1,"to":1,"slice":{"content":[{"type":"text","text":"x"}]}}]"#;
        let marked = r#"{"type":"paragraph","content":[{"type":"text","text":"w","marks":[{"type":"bold"},{"type":"italic"}]}]}"#;
        for (node, count) in [(r#"{"type":"paragraph"}"#, 1), (r#"{"type":"paragraph"}"#, 500), (r#"{"type":"paragraph"}"#, 6000), (marked, 100), (marked, 1500)] {
            let content = format!(r#"{{"type":"doc","content":[{}]}}"#, vec![node; count].join(","));
            let (result, _, reviewed) = apply(&content, step, Uuid::from_u128(1)).ok().unwrap_or_else(|| panic!("{count} of {node}"));
            assert!(reviewed.0 && result.contains("\"x"));
        }
        assert!(apply(r#"{"type":"doc","content":[{"type":"paragraph"}]}"#, "[{}]", Uuid::from_u128(1)).is_err());
    }

    #[test]
    fn the_embedded_editor_has_the_same_schema_version() {
        let runtime = rquickjs::Runtime::new().unwrap();
        let version: i64 = rquickjs::Context::full(&runtime).unwrap().with(|ctx| {
            ctx.eval::<(), _>(include_str!("authority.js")).unwrap();
            ctx.globals().get("documentSchemaVersion").unwrap()
        });
        assert_eq!(version, super::SCHEMA_VERSION);
    }
}
