//! Settings v1. Store only declared choices. Replay and changes share the same row lock.
use super::*;
use axum::extract::{Path as RoutePath, RawQuery};
use fuzzypeanut_sdk::{AuthorizationCheck, Decision, SettingsPermission, SettingsPermissionCheck};
use std::collections::BTreeMap;
type Choices = BTreeMap<String, Value>;
type Reply = Result<Response, Fault>;
const PREFIX: &str = "org.fuzzypeanut.documents.";

fn valid(key: &str, value: &Value) -> bool {
    match key {
        "library-layout" => matches!(value.as_str(), Some("grid" | "list")),
        "theme" => matches!(value.as_str(), Some("system" | "light" | "dark")),
        "zoom" => value
            .as_str()
            .is_some_and(|s| s == "fit" || s.parse::<f64>().is_ok_and(|v| (0.1..=5.0).contains(&v))),
        "show-ruler" => value.is_boolean(),
        "show-outline" => value.is_boolean(),
        "show-word-count" => value.is_boolean(),
        "spellcheck" => value.is_boolean(),
        "member-storage" => value.as_i64().is_some_and(|size| (1..=10_000).contains(&size)),
        _ => false,
    }
}

fn known(key: &str) -> bool {
    matches!(
        key,
        "library-layout" | "theme" | "zoom" | "show-ruler" | "show-outline" | "show-word-count" | "spellcheck"
    )
}

fn response(value: Value) -> Response {
    ([(header::CACHE_CONTROL, "no-store")], Json(value)).into_response()
}

fn conflict(code: &str) -> Response {
    (StatusCode::CONFLICT, Json(json!({"code":code}))).into_response()
}

async fn authorize(
    app: &App,
    headers: &HeaderMap,
    level: &str,
    subject: Option<Uuid>,
) -> Result<Claims, Fault> {
    let permission = match level {
        "personal" | "effective" => return actor(app, headers).await,
        "diagnosis" => SettingsPermission::Diagnose,
        "server" => SettingsPermission::Server,
        "organization" => SettingsPermission::Organization,
        _ => return Err(INVALID),
    };
    let who = unverified_claims(app, headers)?;
    if who.device_protocol.is_some() || who.device_books.is_some() || who.organization_id.is_empty() {
        return Err(UNAUTHORIZED);
    }
    let resource = ResourceReference {
        organization_id: who.organization_id.clone(),
        owner: PLUGIN.into(),
        resource_type: "platform.route".into(),
        id: "personal".into(),
        capability_version: "1.0.0".into(),
    };
    let check = AuthorizationCheck {
        organization_id: who.organization_id.clone(),
        action: ACTION.into(),
        resource,
    };
    let request = SettingsPermissionCheck {
        check,
        permission,
        member_id: subject.map(|id| id.to_string()),
    };
    match app
        .authorization
        .check_settings_permission(&request, &who.delegation)
        .await
    {
        Ok(result) if result.decision == Decision::Allow => Ok(who),
        Ok(_)
        | Err(fuzzypeanut_sdk::Error::Api {
            status: 400 | 402..=499, ..
        }) => Err(DENIED),
        Err(_) => Err(UNAVAILABLE),
    }
}

fn scope(who: &Claims, level: &str) -> (String, String) {
    let org = if level == "server" {
        String::new()
    } else {
        who.organization_id.clone()
    };
    let member = if level == "personal" {
        who.sub.to_string()
    } else {
        String::new()
    };
    (org, member)
}

async fn read(db: &mut sqlx::PgConnection, org: &str, member: &str) -> Result<(i64, Choices), Fault> {
    let row: Option<(i64, String)> = sqlx::query_as(
        "SELECT revision,choices::text FROM editor_settings WHERE organization=$1 AND member=$2",
    )
    .bind(org)
    .bind(member)
    .fetch_optional(db)
    .await?;
    match row {
        Some((revision, text)) => Ok((revision, serde_json::from_str(&text).map_err(|_| UNAVAILABLE)?)),
        None => Ok((0, Choices::new())),
    }
}

async fn record(
    db: &mut sqlx::PgConnection,
    who: &Claims,
    level: &str,
    subject: Option<Uuid>,
) -> Result<(), Fault> {
    sqlx::query(
        "INSERT INTO editor_setting_audit (id,organization,actor,subject,operation) VALUES ($1,$2,$3,$4,$5)",
    )
    .bind(Uuid::new_v4())
    .bind(&who.organization_id)
    .bind(who.sub)
    .bind(subject)
    .bind(level)
    .execute(db)
    .await?;
    Ok(())
}

async fn resolve(db: &mut sqlx::PgConnection, org: &str, subject: Uuid) -> Result<Value, Fault> {
    let (_, personal) = read(db, org, &subject.to_string()).await?;
    let mut result = json!({});
    for name in [
        "library-layout",
        "theme",
        "zoom",
        "show-ruler",
        "show-outline",
        "show-word-count",
        "spellcheck",
    ] {
        let key = format!("{PREFIX}{name}");
        result[&key] = personal
            .get(&key)
            .map_or(Value::Null, |value| json!({"source":"personal","value":value}));
    }
    result[PAGE] = json!(setup(db, org, Some(subject)).await?);
    let (_, server) = read(db, "", "").await?;
    result[MEMBER_STORAGE] = server.get(MEMBER_STORAGE)
        .map_or(Value::Null, |value| json!({"source":"server","value":value}));
    Ok(result)
}

pub async fn get(
    State(app): State<Arc<App>>,
    RoutePath(level): RoutePath<String>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
    method: Method,
    body: Bytes,
) -> Reply {
    if method != Method::GET || query.is_some() || !body.is_empty() || level == "diagnosis" {
        return Err(INVALID);
    }
    let who = authorize(&app, &headers, &level, None).await?;
    let mut tx = app.db.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        .execute(&mut *tx)
        .await?;
    let result = if level == "effective" {
        json!({"values": resolve(&mut tx, &who.organization_id, who.sub).await?})
    } else {
        let (org, member) = scope(&who, &level);
        let (revision, values) = read(&mut tx, &org, &member).await?;
        let snapshot = json!({"revision":revision, "values":values});
        let snapshot = if headers.contains_key("x-fp-include-inherited") {
            if level != "organization"
                || headers.get_all("x-fp-include-inherited").iter().count() != 1
                || headers["x-fp-include-inherited"] != "server"
            {
                return Err(INVALID);
            }
            let (_, inherited) = read(&mut tx, "", "").await?;
            json!({"revision":revision, "values":values, "inherited":inherited})
        } else {
            snapshot
        };
        snapshot
    };
    tx.commit().await?;
    if matches!(level.as_str(), "organization" | "server") {
        authorize(&app, &headers, &level, None).await?;
    }
    Ok(response(result))
}

pub async fn diagnose(
    State(app): State<Arc<App>>,
    RoutePath(raw): RoutePath<String>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
    method: Method,
    body: Bytes,
) -> Reply {
    let member = Uuid::parse_str(&raw).map_err(|_| INVALID)?;
    if member.to_string() != raw || query.is_some() || method != Method::GET || !body.is_empty() {
        return Err(INVALID);
    }
    let who = authorize(&app, &headers, "diagnosis", Some(member)).await?;
    let mut tx = app.db.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        .execute(&mut *tx)
        .await?;
    let result = resolve(&mut tx, &who.organization_id, member).await?;
    authorize(&app, &headers, "diagnosis", Some(member)).await?;
    record(&mut tx, &who, "diagnosis", Some(member)).await?;
    tx.commit().await?;
    Ok(response(json!({"values": result})))
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Write {
    revision: i64,
    request_id: String,
    #[serde(deserialize_with = "unique")]
    values: Choices,
}

fn unique<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Choices, D::Error> {
    struct Unique;
    impl<'de> serde::de::Visitor<'de> for Unique {
        type Value = Choices;
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("unique settings")
        }
        fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<Choices, A::Error> {
            let mut values = Choices::new();
            while let Some((key, value)) = map.next_entry()? {
                if values.insert(key, value).is_some() {
                    return Err(serde::de::Error::custom("duplicate setting"));
                }
            }
            Ok(values)
        }
    }
    d.deserialize_map(Unique)
}

pub async fn put(
    State(app): State<Arc<App>>,
    RoutePath(level): RoutePath<String>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
    body: Bytes,
) -> Reply {
    if query.is_some()
        || body.len() > 16_384
        || matches!(level.as_str(), "diagnosis" | "effective")
        || headers.contains_key("x-fp-include-inherited")
        || !headers
            .get(header::CONTENT_TYPE)
            .and_then(|h| h.to_str().ok())
            .is_some_and(|s| s.split(';').next() == Some("application/json"))
    {
        return Err(INVALID);
    }
    let who = authorize(&app, &headers, &level, None).await?;
    let input: Write = serde_json::from_slice(&body).map_err(|_| INVALID)?;
    let id = Uuid::parse_str(&input.request_id).map_err(|_| INVALID)?;
    if id.to_string() != input.request_id
        || input.values.is_empty()
        || !(0..=9_007_199_254_740_991).contains(&input.revision)
    {
        return Err(INVALID);
    }
    let (org, member) = scope(&who, &level);
    let mut tx = app.db.begin().await?;
    // Higher layers serialize changes with lower settings and lock checks.
    let lock = if level == "personal" {
        "SELECT revision FROM editor_settings WHERE organization='' AND member='' FOR SHARE"
    } else {
        "SELECT revision FROM editor_settings WHERE organization='' AND member='' FOR UPDATE"
    };
    sqlx::query(lock).fetch_one(&mut *tx).await?;
    sqlx::query("INSERT INTO editor_settings (organization,member) VALUES ($1,$2) ON CONFLICT DO NOTHING")
        .bind(&org)
        .bind(&member)
        .execute(&mut *tx)
        .await?;
    sqlx::query("SELECT revision FROM editor_settings WHERE organization=$1 AND member=$2 FOR UPDATE")
        .bind(&org)
        .bind(&member)
        .fetch_one(&mut *tx)
        .await?;
    authorize(&app, &headers, &level, None).await?;
    let payload = serde_json::to_string(&input).map_err(|_| INVALID)?;
    let replay: Option<(bool, String)> = sqlx::query_as(
        "SELECT payload=$5::text::jsonb,response::text FROM editor_setting_receipt
         WHERE organization=$1 AND member=$2 AND actor=$3 AND request_id=$4",
    )
    .bind(&org)
    .bind(&member)
    .bind(who.sub)
    .bind(id)
    .bind(&payload)
    .fetch_optional(&mut *tx)
    .await?;
    if let Some((same, saved)) = replay {
        if !same {
            return Ok(conflict("REQUEST_ID_REUSED"));
        }
        return Ok(response(serde_json::from_str(&saved).map_err(|_| UNAVAILABLE)?));
    }
    let (revision, mut values) = read(&mut tx, &org, &member).await?;
    if revision != input.revision {
        return Ok(conflict("STALE_REVISION"));
    }
    for (key, value) in input.values {
        let name = key.strip_prefix(PREFIX).ok_or(INVALID)?;
        if key == PAGE {
            if level != "server" {
                let inherited = setup(&mut tx, if level == "personal" { &org } else { "" }, None).await?;
                if inherited.is_some_and(|v| v.locked) {
                    return Err(DENIED);
                }
            }
            if value.is_null() {
                values.remove(&key);
            } else {
                let layer: OverrideLayer = serde_json::from_value(value.clone()).map_err(|_| INVALID)?;
                if level == "personal" && layer.locked {
                    return Err(INVALID);
                }
                page(&layer.value)?;
                values.insert(key, value);
            }
            continue;
        }
        let storage = key == MEMBER_STORAGE;
        if level != if storage { "server" } else { "personal" } || !(storage || known(name)) {
            return Err(INVALID);
        }
        if value.is_null() {
            values.remove(&key);
        } else if valid(name, &value) {
            values.insert(key, value);
        } else {
            return Err(INVALID);
        }
    }
    let next: i64 = sqlx::query_scalar(
        "UPDATE editor_settings SET revision=revision+1, choices=$3::text::jsonb WHERE organization=$1 AND member=$2 RETURNING revision")
        .bind(&org).bind(&member).bind(json!(values).to_string()).fetch_one(&mut *tx).await?;
    let result = json!({"revision":next,"values":values});
    sqlx::query("INSERT INTO editor_setting_receipt VALUES ($1,$2,$3,$4,$5::text::jsonb,$6::text::jsonb)")
        .bind(&org)
        .bind(&member)
        .bind(who.sub)
        .bind(id)
        .bind(payload)
        .bind(result.to_string())
        .execute(&mut *tx)
        .await?;
    record(&mut tx, &who, &level, None).await?;
    tx.commit().await?;
    Ok(response(result))
}

use fuzzypeanut_sdk::settings::{Layers, OverrideLayer, OverrideResult, resolve_override};
const PAGE: &str = "org.fuzzypeanut.documents.page-setup";
const MEMBER_STORAGE: &str = "org.fuzzypeanut.documents.member-storage";

/// What the documents of one member may take as PostgreSQL stores them, in bytes. The setting counts GiB.
pub(super) async fn member_storage(db: &mut sqlx::PgConnection) -> Result<i64, Fault> {
    let (_, server) = read(db, "", "").await?;
    Ok(server.get(MEMBER_STORAGE).and_then(Value::as_i64).unwrap_or(10) << 30)
}

fn page(raw: &Value) -> Result<Value, Fault> {
    let parts: Vec<_> = raw.as_str().ok_or(INVALID)?.split_ascii_whitespace().collect();
    let [paper, orientation, top, right, bottom, left, color] = parts.as_slice() else {
        return Err(INVALID);
    };
    let (mut w, mut h) = match *paper {
        "letter" => (612., 792.),
        "legal" => (612., 1008.),
        "tabloid" => (792., 1224.),
        "statement" => (396., 612.),
        "executive" => (522., 756.),
        "a3" => (841.89, 1190.55),
        "a4" => (595.28, 841.89),
        "a5" => (419.53, 595.28),
        "b5" => (498.9, 708.66),
        _ => return Err(INVALID),
    };
    match *orientation {
        "landscape" => std::mem::swap(&mut w, &mut h),
        "portrait" => (),
        _ => return Err(INVALID),
    }
    let number = |v: &str| {
        v.parse::<f64>()
            .ok()
            .filter(|n| (0.0..=1000.0).contains(n))
            .ok_or(INVALID)
    };
    let (t, r, b, l) = (number(top)?, number(right)?, number(bottom)?, number(left)?);
    if l + r > w - 72.
        || t + b > h - 72.
        || color.len() != 7
        || !color.starts_with('#')
        || !color[1..].bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err(INVALID);
    }
    Ok(
        json!({"size":paper, "orientation":orientation, "color":color, "margins":{"top":t,"right":r,"bottom":b,"left":l}}),
    )
}

async fn setup(
    db: &mut sqlx::PgConnection,
    org: &str,
    member: Option<Uuid>,
) -> Result<Option<OverrideResult>, Fault> {
    let rows: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT organization,member,(choices->$1::text)::text FROM editor_settings
         WHERE choices ? $1 AND ((organization='' AND member='') OR
         (organization=$2 AND (member='' OR member=$3)))",
    )
    .bind(PAGE)
    .bind(org)
    .bind(member.map(|id| id.to_string()))
    .fetch_all(db)
    .await?;
    let mut layers = Layers {
        server: None,
        organization: None,
        personal: None,
    };
    for (organization, actor, raw) in rows {
        let layer = Some(serde_json::from_str(&raw).map_err(|_| UNAVAILABLE)?);
        if organization.is_empty() {
            layers.server = layer;
        } else if actor.is_empty() {
            layers.organization = layer;
        } else {
            layers.personal = layer;
        }
    }
    Ok(resolve_override(&layers))
}

pub(super) async fn default_page(
    db: &mut sqlx::PgConnection,
    who: &Claims,
) -> Result<Option<Value>, Fault> {
    let result = setup(db, &who.organization_id, Some(who.sub)).await?;
    result.map(|result| page(&result.value)).transpose()
}

#[cfg(test)]
mod page_tests {
    use super::*;
    #[test]
    fn defaults_require_printable_margins_and_valid_color() {
        assert!(page(&json!("a4 landscape 72 72 72 72 #ffffff")).is_ok());
        for raw in [
            "letter portrait 72 300 72 300 #ffffff",
            "letter portrait 1 1 -1 1 #ffffff",
            "a4 landscape 1 1 1 1 red",
            "a4 landscape 0 NaN 0 1 #ffffff",
        ] {
            assert!(page(&json!(raw)).is_err());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_declared_choices_and_unique_keys() {
        assert!(valid("library-layout", &json!("grid")));
        assert!(!valid("library-layout", &json!({})));
        assert!(!known("unknown"));
        assert!(
            serde_json::from_str::<Write>(r#"{"requestId":"a","revision":1,"values":{"k":false,"k":true}}"#)
                .is_err()
        );
    }
}
