use super::*;
use sqlx::{PgConnection, PgExecutor};

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Decision {
    pub matched_group_ids: Vec<String>,
    #[serde(default)]
    pub policy_revision: i64,
}

pub(super) async fn matching(app: &App, who: &Claims, candidates: &[String]) -> Result<Decision, Fault> {
    let mut matching = Decision::default();
    for groups in candidates.chunks(32) {
        let body = json!({
            "check":{"organizationId":who.organization_id,"action":ACTION,
                     "resource":{"organizationId":who.organization_id,"owner":PLUGIN,
                       "type":"platform.route","id":"personal","capabilityVersion":"1.0.0"}},
            "groupIds":groups
        });
        let decision: Decision = app.authorization.request(
            Method::POST, "/api/v1/authorization/group-membership/check", &who.delegation, Some(&body), None
        ).await.map_err(|error| match error {
            fuzzypeanut_sdk::Error::Api { status:401 | 403, .. } if !who.expired() => DENIED,
            _ => UNAVAILABLE,
        })?;
        if decision.policy_revision <= 0 ||
            (matching.policy_revision != 0 && matching.policy_revision != decision.policy_revision) ||
            decision.matched_group_ids.iter().any(|group| !groups.contains(group)) {
            return Err(UNAVAILABLE);
        }
        matching.policy_revision = decision.policy_revision;
        matching.matched_group_ids.extend(decision.matched_group_ids);
    }
    Ok(matching)
}

async fn granted(db:impl PgExecutor<'_>, who:&Claims, id:Uuid) -> Result<Vec<String>,Fault> {
    Ok(sqlx::query_scalar(
        "SELECT group_id FROM document_group_grant WHERE organization=$1 AND document_id=$2 ORDER BY group_id LIMIT 32")
        .bind(&who.organization_id).bind(id).fetch_all(db).await?)
}

/// Asks Authorization for the groups of the member, before the caller opens a transaction. No connection or row lock waits
/// for the answer. The grants themselves are read again by `role`, under the caller's lock.
pub(super) async fn decide(app:&App, who:&Claims, id:Uuid) -> Result<Decision,Fault> {
    let decision=authorized_matches(app,who,&granted(&app.db,who,id).await?).await;
    // Without groups the member may still have the same role, such as the owner always has.
    if decision.is_err() && who.expired() && !groups_can_add(&app.db,who,id).await? { return Ok(Decision::default()); }
    decision
}

/// Whether any group has a stronger role on the document than the member has without groups.
async fn groups_can_add(db:impl PgExecutor<'_>, who:&Claims, id:Uuid) -> Result<bool,Fault> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS(SELECT FROM document_group_grant g JOIN document d ON (d.organization,d.id)=(g.organization,g.document_id)
           WHERE g.organization=$1 AND g.document_id=$2 AND d.deleted_at IS NULL
             AND array_position(roles,g.role) < coalesce(array_position(roles,document_role($1,$2,$3)),5))
         FROM (SELECT ARRAY['owner','editor','commenter','viewer'] AS roles) ranked")
        .bind(&who.organization_id).bind(id).bind(who.sub).fetch_one(db).await?)
}

pub(super) async fn authorized_matches(app:&App, who:&Claims, candidates:&[String]) -> Result<Decision,Fault> {
    match matching(app,who,candidates).await {
        // An unadmitted group never confers rights. Preserve independent grants.
        Err(Fault(StatusCode::FORBIDDEN, _, _)) => Ok(Decision::default()),
        result => result,
    }
}

pub(super) async fn role(db:&mut PgConnection, who:&Claims, id:Uuid, groups:&Decision) -> Result<Option<String>,Fault> {
    // After a long wait for a lock the answer about the groups is too old, if the role depends on it.
    if who.expired() && !groups.matched_group_ids.is_empty() && groups_can_add(&mut *db,who,id).await? { return Err(UNAVAILABLE); }
    Ok(sqlx::query_scalar("SELECT document_role($1,$2,$3,$4)")
        .bind(&who.organization_id).bind(id).bind(who.sub).bind(&groups.matched_group_ids).fetch_one(db).await?)
}

/// For the office provider, which calls with its own transaction.
pub(super) async fn access(app:&App, db:&mut PgConnection, who:&Claims, id:Uuid) -> Result<Option<String>,Fault> {
    let groups=granted(&mut *db,who,id).await?;
    let decision=authorized_matches(app,who,&groups).await;
    if decision.is_err() && who.expired() && !groups_can_add(&mut *db,who,id).await? { return role(db,who,id,&Decision::default()).await; }
    role(db,who,id,&decision?).await
}
