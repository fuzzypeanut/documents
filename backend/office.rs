use super::*;
use fp_office_provider as office;
use sqlx::{Postgres, Transaction};

impl From<Fault> for office::Fault {
    fn from(error: Fault) -> Self {
        match error.0 {
            StatusCode::NOT_FOUND => office::MISSING,
            _ => Self(error.0,error.1,error.2),
        }
    }
}

impl office::Member for Claims {
    fn organization(&self) -> &str { &self.organization_id }
    fn id(&self) -> Uuid { self.sub }
}

#[derive(Deserialize)]
#[serde(rename_all="camelCase", deny_unknown_fields)]
struct Bundle<'a> {
    format: String,
    format_version: i64,
    title: String,
    #[serde(borrow)]
    content: &'a RawValue,
    #[serde(borrow, default, deserialize_with = "json::at_most::<_, _, 100>")]
    comments: Vec<&'a RawValue>,
}

/// The provider keeps up to three copies of a file (8 MiB), or of a coded part of it, beside what this application takes
/// for the content.
const TRANSFER: usize = 24 * 1024 * 1024;

/// Reserves that memory for the requests of the provider that handle a whole file or a part.
pub(super) async fn transfers(request: axum::extract::Request, next: axum::middleware::Next) -> Response {
    if !["/import/complete", "/exports", "/export/chunk"].iter().any(|end| request.uri().path().ends_with(end)) {
        return next.run(request).await;
    }
    match json::ANSWERS.reserve(None, TRANSFER).await {
        Ok(memory) => next.run(request).await.map(|body| json::hold(body, memory)),
        Err(reason) => Fault::from(reason).into_response(),
    }
}

impl office::Provider for App {
    type Actor = Claims;
    const PLUGIN: &'static str = PLUGIN;
    const KIND: &'static str = "document";
    const OPEN: &'static str = "/document";
    const MIME: &'static str = "application/vnd.fuzzypeanut.document+json";
    const EXTENSION: &'static str = ".fpdoc";

    fn db(&self) -> &PgPool { &self.db }

    async fn actor(&self, headers: &HeaderMap) -> Result<Claims,office::Fault> {
        Ok(actor(self,headers).await?)
    }

    async fn list(&self, who: &Claims, query: &str, after: Option<Uuid>, count: i64)
        -> Result<Vec<office::Resource>,office::Fault>
    {
        Ok(library::office_listing(self,who,query,after,count).await?)
    }

    async fn resource(&self, tx: &mut Transaction<'_,Postgres>, who: &Claims, id: Uuid)
        -> Result<office::Resource,office::Fault>
    {
        let row: (String,chrono::DateTime<chrono::Utc>) = sqlx::query_as(
            "SELECT title,updated_at FROM document WHERE organization=$1 AND id=$2 AND deleted_at IS NULL FOR SHARE")
            .bind(&who.organization_id).bind(id).fetch_optional(&mut **tx).await?.ok_or(office::MISSING)?;
        let role = groups::access(self,tx,who,id).await?.ok_or(office::MISSING)?;
        Ok(office::Resource{id,title:row.0,updated_at:row.1,role})
    }

    async fn create(&self, tx: &mut Transaction<'_,Postgres>, who: &Claims, title: &str, source: Option<&[u8]>)
        -> Result<office::Resource,office::Fault>
    {
        let (mut _memory, mut _turn) = (None, None);
        let (content, action) = if let Some(bytes) = source {
            let bundle: Bundle = serde_json::from_slice(bytes).map_err(|_| office::FAILED)?;
            // Import cannot attribute an existing discussion to its original canonical users.
            // Reject rather than flatten or impersonate them.
            if bundle.format!="fuzzypeanut-document" || !(1..=2).contains(&bundle.format_version) || bundle.title.is_empty()
                || !bundle.comments.is_empty() {
                return Err(office::FAILED);
            }
            let content = bundle.content.get();
            let size = json::scan(content.as_bytes(), &LIMITS).map_err(|_| office::FAILED)?;
            if size.written > MAX_CONTENT { return Err(office::FAILED); }
            // At most two transfers run at once, so the others still get a database connection while this one waits.
            _memory = Some(json::WORK.reserve(Some(who.sub), size.bytes + content.len() * 3).await.map_err(Fault::from)?);
            _turn = json::turn(content.len()).await.map_err(Fault::from)?;
            (content,"import")
        } else {
            (r#"{"type":"doc","content":[{"type":"paragraph"}]}"#,"create")
        };
        let tree = json::Tree::parse(content.as_bytes()).map_err(|_| office::FAILED)?;
        if !validation::document(&tree) { return Err(office::FAILED); }
        let id = Uuid::new_v4();
        insert_document(tx,who,id,title,content,&tree,source.is_none(),Vec::new()).await.map_err(|error| {
            if source.is_some() && error.0==StatusCode::BAD_REQUEST { office::FAILED } else { error.into() }
        })?;
        record(tx,who,id,Uuid::new_v4(),action,&Sha256::digest(source.unwrap_or(title.as_bytes())),
            StatusCode::CREATED,&json!({"id":id,"revision":1})).await?;
        self.resource(tx,who,id).await
    }

    async fn render(&self, tx: &mut Transaction<'_,Postgres>, who: &Claims, resource: &office::Resource)
        -> Result<Vec<u8>,office::Fault>
    {
        let size: i64 = sqlx::query_scalar("SELECT octet_length(content::text)::bigint + (SELECT coalesce(sum(octet_length(data::text)+2),0)
            FROM document_comment WHERE organization=$1 AND document_id=$2)::bigint FROM document WHERE organization=$1 AND id=$2")
            .bind(&who.organization_id).bind(resource.id).fetch_one(&mut **tx).await?;
        let _memory = json::WORK.reserve(Some(who.sub), reading(size as usize)).await.map_err(Fault::from)?;
        let data: String = sqlx::query_scalar("SELECT json_build_object('format','fuzzypeanut-document','formatVersion',
            CASE WHEN jsonb_path_exists(content,'$.**.type ? (@ == \"inserted_content\")') THEN 2 ELSE 1 END,
            'title',$3::text,'content',content,'comments',(SELECT coalesce(json_agg(data ORDER BY position),'[]')
                FROM document_comment WHERE organization=$1 AND document_id=$2))::text FROM document WHERE organization=$1 AND id=$2")
            .bind(&who.organization_id).bind(resource.id).bind(&resource.title).fetch_one(&mut **tx).await?;
        let data = json::compact(data.into_bytes());
        record(tx,who,resource.id,Uuid::new_v4(),"export",&Sha256::digest(&data),StatusCode::OK,
            &json!({"id":resource.id})).await?;
        Ok(data)
    }
}
