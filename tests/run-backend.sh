#!/usr/bin/env bash
set -euo pipefail
tests=$(cd "$(dirname "$0")" && pwd)
cd "${FP_PLATFORM_DIR:?Set FP_PLATFORM_DIR to the pinned platform}"
root=$(mktemp -d /tmp/fp-documents-test.XXXXXXXX)
project="fp-documents-$(basename "$root" | cut -d . -f 2 | tr '[:upper:]' '[:lower:]')"
export FP_SECRETS_DIR="$root"
postgres=postgres@sha256:64c8b0d31e4ab6ea665e8426ea406a94bf52de3c05b3a4a8bf713704eefa9328
python=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
authorization=${FP_TEST_AUTHORIZATION_IMAGE:-fuzzypeanut-authorization:controlled-0004}
documents=${FP_TEST_DOCUMENTS_IMAGE:-fuzzypeanut-documents:implementation}
# The service runs with the memory that its package declares.
memory=$(sed -n 's/.*"memoryMiB":\([0-9]*\).*/\1m/p' "$tests/../package.py")
compose() { docker compose -p "$project" -f components/deploy/compose.yaml -f components/deploy/tests/compose.test.yaml "$@"; }
cleanup() {
    docker rm -f "$project-documents" "$project-audit" "$project-authorization" "$project-identity" >/dev/null 2>&1 || true
    compose down --volumes >/dev/null 2>&1 || true
    docker run --rm --network none -v "$root:/fixture" --entrypoint sh "$postgres" -ec 'find /fixture -mindepth 1 -delete'
    rmdir "$root"
}
trap cleanup EXIT
docker run --rm --network none -v "$root:/fixtures" -v "$PWD/components/deploy/tests:/tests:ro" \
    --entrypoint sh "$postgres" /tests/make-fixtures.sh
fixture() {
    docker run --rm --network "${project}_postgres" --user 999:999 -v "$root/client:/fixture" \
        -v "$tests:/tests:ro" "$python" python -B /tests/backend.py "$@"
}
compose up -d --wait postgres
fixture prepare
compose exec -T postgres sh -ec 'export PGUSER=postgres PGPASSWORD="$(cat /run/fp/admin-password)"
    sh /etc/fp/provision-db.sh authorization /fixture/first-migration /fixture/first-runtime >/dev/null
    sh /etc/fp/provision-db.sh documents /fixture/second-migration /fixture/second-runtime application >/dev/null'
run_authority() {
    docker run --rm --network "${project}_postgres" --user 999:999 -v "$root/client:/fixture:ro" \
        -e FP_DATABASE_URL_FILE=/fixture/authorization-migration "$authorization" "$@"
}
run_authority migrate
run_authority workload-key admit documents-test fixture-issuer /fixture/issuer.pub
run_authority workload-key admit documents-test "fp.workload.$(printf '%064d' 0)" /fixture/readiness.pub
for org in org-first org-second; do run_authority install-policy documents-test "$org" 0 "/fixture/policy-$org"; done
source components/deploy/tests/sharing-identity-stub.sh
start_sharing_identity "$root" "$project" "${project}_postgres" "$postgres" "$python"
docker run -d --name "$project-authorization" --network "${project}_postgres" --network-alias fp-client \
    --user 999:999 -v "$root/client:/run/fp:ro" -v "$root/client:/fixture:ro" -e FP_DATABASE_URL_FILE=/run/fp/authorization-runtime \
    -e FP_DELEGATION_ISSUER=fixture-issuer -e FP_SETTINGS_GATEWAY_ISSUER=admin-gateway -e FP_SETTINGS_ADMIN_ORGANIZATION=org-first \
    -e FP_WORKLOAD_TRUST_FILE=/run/fp/trust -e FP_INSTALLATION_CEILING_FILE=/run/fp/ceiling \
    -e FP_SHARING_DIRECTORY_ADMISSION_FILE=/run/fp/sharing-admission.json -e FP_SHARING_IDENTITY_ORIGIN=https://identity:8443 \
    -e FP_SHARING_IDENTITY_CA_FILE=/run/fp/ca.crt -e FP_SHARING_IDENTITY_KEY_FILE=/run/fp/sharing-identity.key \
    -e FP_SHARING_CURSOR_KEY_FILE=/run/fp/sharing-cursor.key "$authorization" >/dev/null
docker run --rm --network "${project}_postgres" -v "$root/client:/fixture:ro" \
    -e FP_DATABASE_URL_FILE=/fixture/documents-migration "$documents" migrate
docker run -d --name "$project-documents" --network "${project}_postgres" --network-alias client \
    --memory "$memory" --memory-swap "$memory" --read-only --cap-drop ALL --security-opt no-new-privileges -v "$root/client:/run/fp/workload:ro" -v "$root/client:/fixture:ro" "$documents" >/dev/null
fixture crud || { docker logs "$project-documents"; docker logs "$project-authorization"; exit 1; }
fixture losses
docker restart "$project-documents" >/dev/null
fixture persisted
fixture bounds || { docker inspect "$project-documents" --format '{{json .State}}'; exit 1; }
fixture stalled
# Connections and buffers give the memory back.
sleep 2
docker stats --no-stream --format '{{.MemUsage}}' "$project-documents" | awk '{ used=$1; sub(/MiB$/,"",used); exit !($1 ~ /MiB$/ && used+0 < 64) }' ||
    { docker stats --no-stream "$project-documents"; exit 1; }
echo "PASS the service gives the memory of large requests back"
psql_documents() {
    compose exec -T postgres sh -ec 'export PGUSER=postgres PGPASSWORD="$(cat /run/fp/admin-password)"
        psql -X -v ON_ERROR_STOP=1 -d fp_documents -qAt'
}
[[ $(psql_documents <<<"SELECT count(*) FROM document d, generate_series(1,3) k WHERE history_bytes[k] <> (SELECT coalesce(sum(pg_column_size(content)),0)
    FROM document_revision r WHERE (r.organization,r.actor,r.document_id,r.kind)=(d.organization,d.actor,d.id,k))") == 0 ]]
aged() { psql_documents <<<"UPDATE document_revision SET occurred_at=occurred_at-interval '$1'"; }
history() { psql_documents <<<"UPDATE document SET history_bytes='{$1}' WHERE title='History'"; }
aged '6 minutes'; fixture aged
history 0,0,1073741824; fixture limits large
psql_documents <<<"UPDATE document_revision SET kept_at=kept_at-interval '31 days'"
fixture limits old
history 1073741824,0,0; aged '2 days'; fixture limits interval
history 268435456,0,0; aged '10 minutes'; fixture limits handover; aged '1 minute'; fixture limits removed
psql_documents <<<"UPDATE document_revision SET kept_at=now()"
history 0,0,1073741824; aged '6 minutes'; fixture limits due
[[ $(psql_documents <<<"SELECT kind FROM document_revision JOIN document d ON (d.organization,d.id)=(document_revision.organization,document_id)
    WHERE d.title='History' ORDER BY version DESC LIMIT 1") == 2 ]]
echo "PASS a copy with the work of others goes where one member cannot push it out"
space="UPDATE editor_settings SET choices=choices"
psql_documents <<<"$space || '{\"org.fuzzypeanut.documents.member-storage\":0}' WHERE organization='' AND member=''"
fixture full
psql_documents <<<"$space - 'org.fuzzypeanut.documents.member-storage' WHERE organization='' AND member=''"
psql_documents <<<"CREATE TABLE sizes AS SELECT id, history_bytes FROM document;
    UPDATE document SET history_bytes='{1073741824,1073741824,1073741824}'"
fixture room
psql_documents <<<"UPDATE document d SET history_bytes=s.history_bytes FROM sizes s WHERE s.id=d.id; DROP TABLE sizes"
# Clients leave while their statements wait for a lock, which then ends in an error. All connections must work afterwards.
abandoned() {
    psql_documents <<SQL &
BEGIN;
LOCK TABLE document;
DO \$\$ BEGIN
    FOR half_second IN 1..60 LOOP
        PERFORM pg_stat_clear_snapshot();
        EXIT WHEN (SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock') >= 8;
        PERFORM pg_sleep(0.5);
    END LOOP;
END \$\$;
SELECT 'waiting ' || count(*) FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock';
DO \$\$ BEGIN PERFORM pg_sleep($1); END \$\$;
COMMIT;
SQL
    local lock=$!
    sleep 2
    fixture abandoned
    wait "$lock"
}
# Longer than the service waits for a lock.
[[ $(abandoned 12) == "waiting 8" ]]
sleep 2
[[ $(abandoned 0) == "waiting 8" ]]
echo "PASS all database connections work again after requests that nobody waited for"
# The database stops while a request waits in it, and goes on later.
# Authorization uses the same database, so the request must have passed it before.
waiting="SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'"
psql_documents <<SQL >/dev/null &
BEGIN;
LOCK TABLE document;
DO \$\$ BEGIN
    FOR half_second IN 1..60 LOOP
        PERFORM pg_stat_clear_snapshot();
        EXIT WHEN ($waiting) > 0;
        PERFORM pg_sleep(0.5);
    END LOOP;
    PERFORM pg_sleep(8);
END \$\$;
COMMIT;
SQL
lock=$!
sleep 1
fixture stopped &
stopped=$!
for _ in $(seq 100); do [[ $(psql_documents <<<"$waiting") == 0 ]] || break; sleep 0.2; done
[[ $(psql_documents <<<"$waiting") == 1 ]]
docker pause "$project-postgres-1" >/dev/null
ended=0
wait "$stopped" || ended=$?
docker unpause "$project-postgres-1" >/dev/null
wait "$lock"
[[ $ended == 0 ]]
sleep 2
[[ $(abandoned 0) == "waiting 8" ]]
fixture heavy
echo "PASS a request ends when the database does not answer, and the service works again afterwards"
shared="SELECT id FROM document WHERE organization='org-first' AND title='Second draft'"
# While the service finds out about groups, it holds no lock on the document.
grouped() {
    psql_documents <<SQL &
BEGIN;
LOCK TABLE document_group_grant;
DO \$\$ BEGIN
    FOR half_second IN 1..60 LOOP
        PERFORM pg_stat_clear_snapshot();
        EXIT WHEN EXISTS (SELECT FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock');
        PERFORM pg_sleep(0.5);
    END LOOP;
END \$\$;
SELECT 'waiting ' || count(*) FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock';
SELECT 'free ' || count(*) FROM ($shared FOR UPDATE SKIP LOCKED) free;
COMMIT;
SQL
    local lock=$!
    sleep 2
    fixture star
    wait "$lock"
}
[[ $(grouped) == $'waiting 1\nfree 1' ]]
echo "PASS no lock on a document waits for the groups of a member"
psql_documents <<<"INSERT INTO document_group_grant SELECT 'org-first', id, 'group-' || n, 'viewer' FROM ($shared) shared, generate_series(1,200) n"
fixture groups
psql_documents <<<"DELETE FROM document_group_grant WHERE group_id LIKE 'group-%'"
[[ $(psql_documents <<<"SELECT bool_or(action='share' AND result @> '{\"recipient\":\"46de3c9a-04d8-41ce-a54e-dde67e4dcbac\",\"role\":\"editor\"}'),
    bool_or(action='read-version' AND result->'version' IS NOT NULL) FROM document_mutation") == "t|t" ]]
echo "PASS the records say who received which role, and that an earlier version was read"
# A group that Authorization has not admitted, and a lock that outlives the proof of a request.
psql_documents <<<"INSERT INTO document_group_grant SELECT 'org-first', id, 'group-waiting', 'viewer' FROM ($shared) shared"
wait_for_lock() {
    # Both requests wait before the time counts, however long their container takes to start.
    psql_documents >/dev/null <<SQL &
BEGIN;
$shared FOR UPDATE;
DO \$\$ BEGIN
    FOR second IN 1..60 LOOP
        PERFORM pg_stat_clear_snapshot();
        EXIT WHEN (SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock') >= 2;
        PERFORM pg_sleep(1);
    END LOOP;
    PERFORM pg_sleep(6);
END \$\$;
COMMIT;
SQL
    local lock=$!
    for _ in $(seq 20); do [[ -n $(psql_documents <<<"$shared FOR UPDATE SKIP LOCKED") ]] || break; done
    fixture waited "$1"
    wait "$lock"
}
wait_for_lock 404
psql_documents <<<"INSERT INTO document_grant (organization,document_id,recipient,role)
    SELECT 'org-first', id, '46de3c9a-04d8-41ce-a54e-dde67e4dcbac', 'editor' FROM ($shared) shared"
wait_for_lock 200
psql_documents <<<"DELETE FROM document_grant WHERE recipient='46de3c9a-04d8-41ce-a54e-dde67e4dcbac'
    AND document_id IN ($shared)"
psql_documents <<<"DELETE FROM document_group_grant WHERE group_id='group-waiting'"
# A successful diagnosis writes one content-free receipt. Denials add none.
compose exec -T postgres sh -ec 'export PGUSER=postgres PGPASSWORD="$(cat /run/fp/admin-password)"
    psql -X -v ON_ERROR_STOP=1 -d fp_documents -At' <<'SQL' | grep -Fx '1|1'
SELECT count(*), count(*) FILTER (WHERE actor='bffffa2f-48e8-4113-9d7c-d0c24c34b64e'
    AND subject=actor AND organization='org-first' AND occurred_at IS NOT NULL)
FROM editor_setting_audit WHERE operation='diagnosis';
SQL
echo "PASS only the authorized diagnosis recorded its actor, subject, organization and time"
compose exec -T postgres sh -ec 'export PGUSER=postgres PGPASSWORD="$(cat /run/fp/admin-password)"
    psql -X -v ON_ERROR_STOP=1 -d fp_documents -At' <<'SQL' | grep -Fx 'f|f|t'
SELECT has_table_privilege(runtime, 'editor_setting_audit', 'UPDATE, DELETE, TRUNCATE'),
       has_table_privilege(runtime, 'editor_setting_receipt', 'UPDATE, DELETE, TRUNCATE'),
       has_table_privilege(runtime, 'editor_setting_audit', 'INSERT')
FROM (SELECT rolname AS runtime FROM pg_roles WHERE rolname IN ('fp_documents_r', 'fp_documents_runtime')) roles;
SQL
echo "PASS the application cannot change its settings receipts or audit rows"
[[ $(psql_documents <<'SQL'
SELECT coalesce(string_agg(allowed, ', '), 'nothing') FROM (SELECT rolname AS runtime FROM pg_roles WHERE rolname IN ('fp_documents_r', 'fp_documents_runtime')) roles,
    LATERAL (VALUES ('_sqlx_migrations','SELECT, INSERT, UPDATE, DELETE, TRUNCATE'), ('document','DELETE, TRUNCATE'), ('document_revision','UPDATE, DELETE, TRUNCATE'),
        ('document_mutation','UPDATE, DELETE, TRUNCATE'), ('document_step','UPDATE, TRUNCATE'), ('document_grant','UPDATE, TRUNCATE'),
        ('document_group_grant','UPDATE, TRUNCATE'), ('document_comment','UPDATE, TRUNCATE')) rights(name,forbidden),
    LATERAL (SELECT name || ' ' || forbidden AS allowed WHERE has_table_privilege(runtime, name, forbidden)
        UNION ALL SELECT 'document ' || c FROM unnest(ARRAY['organization','actor','id','history_bytes']) c WHERE name='document' AND has_column_privilege(runtime, 'document', c, 'UPDATE')) found
SQL
) == nothing ]]
echo "PASS the application has no more rights on its tables than it needs"
# Only the request whose database was stopped ran into the time limit.
[[ $(docker logs "$project-documents" 2>&1 | grep -c "a request was ended") == 1 ]]
echo "PASS no other request ran into the time limit"
# Every application uses this PostgreSQL. When the kernel ends one of its processes for its memory, all of them are interrupted.
compose logs --no-color postgres >"$root/postgres.log" 2>&1
grep -q "ready to accept connections" "$root/postgres.log"
! grep "terminated by signal" "$root/postgres.log" || exit 1
echo "PASS large requests leave PostgreSQL enough memory"
# One record that Audit never takes does not hold back the later ones.
fixture audited
docker run -d --name "$project-audit" --network "container:$project-authorization" --user 999:999 -v "$root/client:/fixture:ro" \
    -v "$tests:/tests:ro" "$python" python -B /tests/backend.py audit >/dev/null
docker restart "$project-documents" >/dev/null
undelivered="SELECT count(*) FROM document_mutation WHERE organization='org-first' AND audit_delivered_at IS NULL"
for _ in $(seq 60); do [[ $(psql_documents <<<"$undelivered") == 1 ]] && break; sleep 1; done
[[ $(psql_documents <<<"$undelivered") == 1 ]] || { docker logs --tail 5 "$project-documents"; docker logs "$project-audit"; exit 1; }
echo "PASS a record that Audit refuses does not hold back the later ones"

# Validate only the synthetic settings transcript. Keep service keys out of this container.
docker run --rm -i -v "$tests/manifest-requirements.lock:/requirements.lock:ro" \
    -v "$PWD/contracts/settings/v1.openapi.json:/settings.json:ro" \
    -v "$root/client/settings.jsonl:/responses:ro" "$python" sh -se <<'CHECK'
pip install -q --disable-pip-version-check --no-cache-dir --require-hashes -r /requirements.lock
python - <<'PYTEST'
import json
from pathlib import Path
from jsonschema import Draft202012Validator
contract = json.loads(Path('/settings.json').read_text())
seen = set()
for line in Path('/responses').read_text().splitlines():
    schema, instance = json.loads(line)
    Draft202012Validator({**contract, "$ref": "#/components/schemas/" + schema},
                         format_checker=Draft202012Validator.FORMAT_CHECKER).validate(instance)
    seen.add(schema)
assert seen == {"Snapshot", "Write", "Effective", "Diagnosis", "Conflict"}, seen
print("PASS live settings exchanges conform to the platform settings v1 contract")
PYTEST
CHECK
