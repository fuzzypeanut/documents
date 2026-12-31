"""Use a disposable real Authorization service and PostgreSQL with synthetic actor proofs."""
import base64
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import ssl
import subprocess
import sys
import time
from urllib.parse import urlencode
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
from uuid import uuid4

root = Path("/fixture")
action = "org.fuzzypeanut.documents.personal"
workload = "fp.workload." + "0" * 64
actor = "bffffa2f-48e8-4113-9d7c-d0c24c34b64e"
other = "46de3c9a-04d8-41ce-a54e-dde67e4dcbac"
url = "https://client:8080/api/v1/plugins/org.fuzzypeanut.documents/documents"

def resource(org):
    return dict(organizationId=org, owner="org.fuzzypeanut.documents", type="platform.route", id="personal",
                capabilityVersion="1.0.0")

def write(name, value):
    (root/name).write_text(value if isinstance(value, str) else json.dumps(value))

def run(*args):
    return subprocess.check_output(args, cwd=root)

# The application's roles are named as the deployment controller names a plugin's: <database>_m and <database>_r.
def role_name(service, role):
    return {"migration": "m", "runtime": "r"}[role] if service == "documents" else role


def prepare():
    for service, position in (("authorization","first"), ("documents","second")):
        for role in ("migration", "runtime"):
            password = (root/f"{position}-{role}").read_text().strip()
            write(f"{service}-{role}", f"postgresql://fp_{service}_{role_name(service, role)}:{password}@postgres/fp_{service}?sslrootcert=/fixture/ca.crt")
    run("openssl", "genpkey", "-algorithm", "ED25519", "-out", "issuer.pem")
    run("openssl", "pkey", "-in", "issuer.pem", "-pubout", "-out", "issuer.pub")
    run("openssl", "genpkey", "-algorithm", "ED25519", "-outform", "DER", "-out", "readiness.pk8")
    run("openssl", "pkey", "-inform", "DER", "-in", "readiness.pk8", "-pubout", "-out", "readiness.pub")
    run("openssl", "genpkey", "-algorithm", "ED25519", "-out", "sharing-identity.key")
    (root/"sharing-cursor.key").write_bytes(os.urandom(32))
    write("identity-names.json", {actor: "Document owner", other: "Document recipient"})
    write("trust", {"fixture-issuer": {"public_key_file":"/run/fp/issuer.pub","scopes":["authorization:check"]},
                   workload: {"public_key_file":"/run/fp/readiness.pub","scopes":["authorization:sharing-directory"]}})
    write("sharing-admission.json", [dict(issuer=workload, route=resource(org), action=action,
                                        resourceType="document", groupIds=[]) for org in ("org-first","org-second")])
    grants = ["platform.settings." + name for name in ("server.manage","organization.manage","diagnose")]
    write("ceiling", {"allow":[action, *grants]})
    # The same actor has the same route permission in both organizations.
    for org in ("org-first", "org-second"):
        place = dict(organizationId=org, owner="fp.authorization", type="platform.organization", id=org, capabilityVersion="1.0.0")
        write(f"policy-{org}", dict(organization={"allow":[action, *grants]}, groups={},
            members={who:{"scopes":{"allow":[action, *grants] if who == actor else [action]}} for who in (actor, other)},
            sharing_directory={"visibleAccounts":[actor, other]},
            entitlements=[dict(actorId=who, action=action, effect="allow", resource=resource(org)) for who in (actor, other)]
            + [dict(actorId=actor, action=a, effect="allow", resource=place) for a in grants]))
    write("gateway-ca.crt", (root/"ca.crt").read_text())
    write("application.json", dict(databaseUrl=(root/"documents-runtime").read_text(),
            authorizationOrigin="https://fp-client:8443", workloadIdentity=workload,
            services={"origin":"https://gateway-services:8445"}))
    return

def encoded(value):
    return base64.urlsafe_b64encode(value).decode().rstrip("=")

def token(org, who, **extra):
    now = int(time.time())
    header = encoded(b'{"alg":"EdDSA","typ":"JWT"}')
    claims = encoded(json.dumps(dict(iss="fixture-issuer", aud="fp.authorization", sub=who, scope="authorization:check",
        iat=now, nbf=now, exp=now+5, jti=str(uuid4()), organization_id=org, action=action,
        resource_owner="org.fuzzypeanut.documents",resource_type="platform.route",resource_id="personal",
        capability_version="1.0.0") | extra).encode())
    payload = f"{header}.{claims}"
    from tempfile import NamedTemporaryFile
    with NamedTemporaryFile(dir=root) as message:
        message.write(payload.encode())
        message.flush()
        signed = run("openssl","pkeyutl","-sign","-rawin","-inkey","issuer.pem","-in",message.name)
    return payload + "." + encoded(signed)

def request(method="GET", id=None, fields=None, revision=None, key=None, org="org-first", who=actor, expected=200, params=None, path="documents", admin=False, timeout=5, proof={}):
    tls = ssl.create_default_context(cafile=root/"ca.crt")
    tls.load_cert_chain(root/"tls.crt",root/"tls.key")
    headers = {"Authorization":"Bearer "+token(org, who, **({"delegated_by":"admin-gateway"} if admin else {}), **proof),"Content-Type":"application/json"}
    if method != "GET":
        headers["Idempotency-Key"] = key or str(uuid4())
    if revision:
        headers["If-Match"] = f'"{revision}"'
    query = dict(params or {})
    if id: query["id"] = id
    target = url.rsplit("/",1)[0] + "/" + path + ("?"+urlencode(query) if query else "")
    try:
        answer = urlopen(Request(target, method=method, headers=headers,
                                 data=json.dumps(fields).encode() if fields else None), context=tls, timeout=timeout)
    except HTTPError as error:
        answer = error
    with answer:
        assert answer.status == expected, (method, answer.status, expected)
        result = json.load(answer)
        if path.startswith("settings/") and expected in (200, 409):
            schema = "Conflict" if expected == 409 else "Diagnosis" if "/diagnosis/" in path else (
                "Effective" if path.endswith("/effective") else "Snapshot")
            with (root/"settings.jsonl").open("a") as transcript:
                if method == "PUT":
                    print(json.dumps(["Write", fields]), file=transcript)
                print(json.dumps([schema, result]), file=transcript)
        return result

def wait_for_documents():
    for _ in range(30):
        try:
            return request()
        except (URLError, AssertionError):
            time.sleep(1)
    raise AssertionError("Documents did not become ready")


def test():
    assert wait_for_documents()["items"] == []
    content = {"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Original wording"}]}]}
    payload = {"title":"First draft","content":content}
    request("POST", fields={"title":"Invalid","content":{"type":"paragraph"}}, expected=400)
    for invalid in (
        {"type":"doc","attrs":{"page":{"color":"red;display:none"}},"content":[{"type":"paragraph"}]},
        {"type":"doc","content":[{"type":"paragraph","content":[{"type":"image","attrs":{"src":"https://example.invalid/photo.png"}}]}]},
        {"type":"doc","content":[{"type":"unknown"}]},
    ):
        request("POST", fields={"title":"Invalid","content":invalid}, expected=400)
    key = str(uuid4())
    review = {"id":"c0123456789abcdef","quote":"Original","anchor":{"from":1,"to":9},"body":"Imported review"}
    review.update(resolved=True, replies=[dict(id="r0123456789abcdef", body="Imported reply")])
    request("POST", fields={**payload, "importedComments":[{**review,"replies":[{**review["replies"][0],"authorId":other}]}]}, expected=400)
    request("POST", fields={**payload, "importedComments":[{**review,"replies":review["replies"]*2}]}, expected=400)
    payload_with_comments = {**payload,"importedComments":[review]}
    request("POST", fields={**payload,"importedComments":[{**review,"anchor":{"from":1,"to":1000}}]}, expected=400)
    request("POST", fields={**payload,"importedComments":[{**review,"authorId":str(other)}]}, expected=400)
    assert request()["items"] == []
    created = request("POST", fields=payload_with_comments, key=key, expected=201)
    doc_id = created["id"]
    assert request("POST", fields=payload_with_comments, key=key, expected=201) == created
    reviews=request(path=f"comments/{doc_id}")["items"]
    assert len(reviews) == 1
    assert reviews[0]["thread"]["resolved"] and reviews[0]["thread"]["resolvedAt"]
    assert reviews[0]["thread"]["replies"][0]["authorId"] == actor
    assert reviews[0]["thread"]["replies"][0]["body"] == "Imported reply"
    assert reviews[0]["thread"]["body"] == review["body"]
    assert reviews[0]["thread"]["authorId"] == str(actor)
    request(path=f"comments/{doc_id}", org="org-second", expected=404)
    request("PUT", doc_id, payload_with_comments, 1, expected=400)
    request("POST", fields={**payload,"title":"Changed retry"}, key=key, expected=409)
    assert request(id=doc_id)["content"] == content
    assert request(org="org-second")["items"] == []
    request(id=doc_id, org="org-second", expected=404)
    request(id=doc_id, who=other, expected=404)
    request("PUT", doc_id, payload, 1, org="org-second", expected=404)
    request("DELETE", doc_id, revision=1, who=other, expected=404)
    request("PUT", doc_id, payload, expected=428)
    result = request("PUT", doc_id, {**payload,"title":"Second draft"}, 1)
    assert result["revision"] == 2
    request("PUT", doc_id, payload, 1, expected=412)
    assert request(id=doc_id, params={"revision":1})["title"] == "First draft"
    review_mark={"type":"reviewChange","attrs":{"id":"s0123456789abcdef","actor":actor,"time":1733000000000,"kind":"insertion","source":None,"before":None}}
    forged_mark={**review_mark,"attrs":{**review_mark["attrs"],"actor":other}}
    change=lambda mark: {"stepType":"replace","from":1,"to":1,"slice":{"content":[{"type":"text","text":"Suggested ","marks":[mark]}]}}
    col_id=str(uuid4())
    col_path=f"collaboration/{doc_id}"
    version=request(path=col_path,params={"version":1})["version"]
    request("POST",path=col_path,fields={"schemaVersion":2,"version":version,"clientId":col_id,"steps":[change(forged_mark)]},expected=400)
    request("POST",path=col_path,fields={"schemaVersion":2,"version":version,"clientId":col_id,"steps":[change(review_mark)]},who=other,expected=404)
    for outdated in ({},{"schemaVersion":1},{"schemaVersion":3}):
        refused=request("POST",path=col_path,fields={"version":version,"clientId":col_id,"steps":[change(review_mark)],**outdated},expected=409)
        assert refused["code"] == "EDITOR_OUTDATED"
    pulled=request(path=col_path,params={"version":version})
    assert (pulled["version"], pulled["schemaVersion"]) == (version, 2)
    accepted=request("POST",path=col_path,fields={"schemaVersion":2,"version":version,"clientId":col_id,"steps":[change(review_mark)]})
    assert accepted["accepted"]
    assert request(id=doc_id)["content"]["content"][0]["content"][0]["marks"]==[review_mark]
    sharing=f"sharing/{doc_id}"
    recipients=request("POST", path=sharing+"/recipients", fields={"query":"recipient"})["items"]
    assert [(item["id"], item["displayName"]) for item in recipients] == [(other, "Document recipient")]
    request("POST", path=sharing+"/recipients", fields={"query":"owner"}, who=other, expected=404)
    peer_client=str(uuid4())
    # The bundle has no draftKey, so the installation's own key protects recovery drafts, per account and document.
    draft_path=f"draft-key/{doc_id}"
    draft=request(path=draft_path)["key"]
    assert len(base64.urlsafe_b64decode(draft+"=")) == 32
    request(path=draft_path,who=other,expected=404)
    request(path=draft_path,org="org-second",expected=404)
    peer_mark={**review_mark,"attrs":{**review_mark["attrs"],"id":"sabcdef0123456789","actor":other}}
    decision={"stepType":"removeMark","from":1,"to":11,"mark":review_mark}
    version=accepted["version"]
    for role in ("viewer","commenter"):
        request("PUT",path=sharing,fields={"recipient":other,"role":role})
        assert request(path=col_path,params={"version":version},who=other)["role"] == role
        request(path=draft_path,who=other,expected=403)
        request("POST",path=col_path,fields={"schemaVersion":2,"version":version,"clientId":peer_client,"steps":[decision]},who=other,expected=403)
    request("PUT",path=sharing,fields={"recipient":other,"role":"editor"})
    accepted_by_peer=request("POST",path=col_path,fields={"schemaVersion":2,"version":version,"clientId":peer_client,"steps":[decision,change(peer_mark)]},who=other)
    assert accepted_by_peer["accepted"]
    assert request(path=draft_path,who=other)["key"] != draft
    result=request(path=col_path,params={"version":version})
    assert result["steps"] == [decision,change(peer_mark)]
    assert request(id=doc_id)["content"]["content"][0]["content"][0]["marks"]==[peer_mark]
    request("PUT",path=sharing,fields={"recipient":other,"role":"revoked"})
    request(path=col_path,params={"version":accepted_by_peer["version"]},who=other,expected=404)
    request("POST",path=col_path,fields={"schemaVersion":2,"version":accepted_by_peer["version"],"clientId":peer_client,"steps":[change(peer_mark)]},who=other,expected=404)
    print("PASS actor-bound suggestions, editor decisions, read-only roles, and withdrawal")
    doomed = request("POST", fields=payload, expected=201)["id"]
    request("DELETE", doomed, revision=1)
    request(id=doomed, expected=404)
    request(id=doomed, params={"revision":1}, expected=404)
    history()
    settings()
    write("persistent-id", doc_id)
    write("persistent-draft-key", draft)
    print("PASS Documents CRUD, revision history, stale edits, exact replay and actor and tenant isolation")

def versions(id):
    return [item["version"] for item in request(id=id, params={"history":"true"})["items"]]

def push(id, *steps, who=actor, expected=200, client={}, **more):
    path = "collaboration/" + id
    position = request(id=id, who=who)["collaborationVersion"]
    fields = dict(schemaVersion=2, version=position, clientId=client.setdefault(who, str(uuid4())), steps=steps, **more)
    return request("POST", path=path, fields=fields, who=who, expected=expected)

def typed(words, *marks):
    return {"stepType":"replace","from":1,"to":1,"slice":{"content":[{"type":"text","text":words,**({"marks":marks} if marks else {})}]}}

def history():
    paragraph = lambda words: {"type":"paragraph","content":[{"type":"text","text":words}]}
    page = lambda words: {"type":"doc","content":[paragraph(words)]}
    text = lambda **version: request(id=id, params=version)["content"]["content"][0]["content"][0]["text"]
    id = request("POST", fields={"title":"History","content":page("First")}, expected=201)["id"]
    assert versions(id) == [1]
    for _ in range(20): push(id, typed("a"))
    # Every edit is stored, and the history has a copy of only some states.
    assert text() == "a" * 20 + "First"
    assert versions(id) == [21, 1]
    assert text(revision=1) == "First"
    assert text(revision=21) == "a" * 20 + "First"
    request(id=id, params={"revision":5}, expected=404)
    # Restoring a version replaces the whole document. What it replaces stays.
    push(id, {"stepType":"replace","from":0,"to":27,"slice":{"content":[paragraph("First")]}})
    assert versions(id) == [22, 21, 1]
    assert (text(), text(revision=21)) == ("First", "a" * 20 + "First")
    # A decision on the change of another member can be taken back.
    request("PUT", path="sharing/" + id, fields={"recipient":other,"role":"editor"})
    mark = {"type":"reviewChange","attrs":{"id":"s0123456789abcdef","actor":actor,"time":1,"kind":"insertion","source":None,"before":None}}
    push(id, typed("Suggested ", mark))
    suggested = request(id=id)["content"]
    decision = {"stepType":"removeMark","from":1,"to":11,"mark":mark}
    push(id, decision, who=other)
    push(id, {**decision,"stepType":"addMark"}, who=other)
    assert request(id=id)["content"] == suggested
    push(id, {"stepType":"replace","from":1,"to":11}, who=other)
    push(id, typed("Suggested ", mark), who=other)
    assert request(id=id)["content"] == suggested
    items = request(id=id, params={"history":"true"})["items"]
    assert [(item["version"], item["actorId"]) for item in items] == [(27, other), (23, actor), (21, actor), (1, actor)]
    write("history-id", id)
    # An editor asks for a copy before an edit that goes on in the next request.
    parts = request("POST", fields={"title":"Parts","content":page("First")}, expected=201)["id"]
    push(parts, typed("a"))
    push(parts, typed("b"))
    push(parts, {"stepType":"replace","from":1,"to":2}, keep=True)
    push(parts, {"stepType":"replace","from":1,"to":2})
    assert versions(parts) == [5, 3, 1]
    assert request(id=parts, params={"revision":3})["content"]["content"][0]["content"][0]["text"] == "baFirst"
    print("PASS the history keeps what a change replaces, without a copy for every edit")

def removed_at_once():
    """Another editor removes what the owner has just written, in ways that do not look large."""
    words = "Words of the owner. " * 200
    cut = lambda to: {"stepType":"replace","from":1,"to":to}
    kept = lambda: max(json.dumps(request(id=id, params={"revision":version})["content"]).count("Words of the owner") for version in versions(id))
    for pushes, most in (([[cut(991)]] * 4, 150), ([[cut(3001.0)]], 200), ([[cut(501), cut(502)]] * 3, 149)):
        id = request("POST", fields={"title":"Losses","content":{"type":"doc","content":[{"type":"paragraph"}]}}, expected=201)["id"]
        request("PUT", path="sharing/" + id, fields={"recipient":other,"role":"editor"})
        push(id, typed(words))
        for steps in pushes: push(id, *steps, who=other)
        assert kept() >= most, (pushes, kept())
    print("PASS the history keeps new work that another member removes at once")

def aged():
    """The caller made the copies older than the shortest interval."""
    id = (root/"history-id").read_text()
    before = versions(id)
    push(id, typed("b"))
    push(id, typed("b"))
    # The first edit replaced a state that equals an earlier copy.
    assert versions(id) == [before[0] + 2, before[0] + 1, *before[1:]]
    print("PASS the history gets another copy after some time")

def limits(case):
    """The caller changed the stored sizes and times of the copies, as many large ones would."""
    id = (root/"history-id").read_text()
    page = lambda words: {"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":words}]}]}
    everything = lambda words: {"stepType":"replace","from":0,"to":sum(len(part["text"]) for part in request(id=id)["content"]["content"][0]["content"]) + 2,
                                "slice":{"content":page(words)["content"]}}
    kept = lambda: "\n".join(json.dumps(request(id=id, params={"revision":version})["content"]) for version in versions(id)[1:])
    paused = lambda: request(id=id, params={"history":"true"})["paused"]
    before = versions(id)
    if case == "large":
        # No space for copies from before large changes, all from the last days.
        assert paused()
        push(id, everything("Own text"), who=other)
        push(id, everything("Own text again"), who=other)
        # Only the edits of the owner that had no copy got one.
        assert versions(id)[1:] == before
        push(id, typed("Words of the owner "))
        push(id, everything("Nothing left"), who=other)
        assert "Words of the owner" in kept()
        assert versions(id)[2:] == before
        print("PASS a member cannot push out the history, and the work of another one is always kept")
    elif case == "old":
        push(id, everything("Later"))
        after = versions(id)
        assert after[1] == before[0] and 1 in after and not {21, 23} <= set(after), after
        print("PASS copies from before large changes give way after 30 days")
    elif case == "interval":
        push(id, typed("b"))
        after = versions(id)
        assert after[1] == before[0] and 1 not in after, after
        print("PASS the history goes on when it is full, and its oldest copy gives way")
    elif case == "handover":
        push(id, typed("Paragraph of the owner " * 60))
        assert versions(id)[1:] == before[1:]
    elif case == "removed":
        # In parts that are not large, by another member, after a minute.
        for _ in range(2): push(id, {"stepType":"replace","from":1,"to":600}, who=other)
        assert "Paragraph of the owner Paragraph" in kept()
        assert versions(id)[2:] == before[1:]
        push(id, typed("Late words of the owner "))
        print("PASS the work of another member is kept before small changes too")
    elif case == "due":
        # The caller made it time for the next copy, with no space for one from before a large change.
        assert paused()
        push(id, everything("Nothing left again"), who=other)
        assert versions(id)[1:] == before

def full():
    """The caller set the space of each member to nothing."""
    id = (root/"history-id").read_text()
    fields = {"title":"More","content":{"type":"doc","content":[{"type":"paragraph"}]}}
    revision = request(id=id)["revision"]
    assert request("POST", fields=fields, expected=413)["code"] == "STORAGE_LIMIT"
    assert request("POST", id, revision=revision, params={"operation":"duplicate"}, expected=413)["code"] == "STORAGE_LIMIT"
    assert imported(json.dumps({"format":"fuzzypeanut-document","formatVersion":1,**fields}).encode())[0] >= 400
    push(id, typed("c"))
    request("PUT", id, fields, revision + 1)
    assert versions(id)[:2] == [revision + 2, revision + 1]
    request("DELETE", id, revision=revision + 2)
    request(id=id, expected=404)
    print("PASS a member at the storage limit can still read, edit and delete, and gets no new documents")

def room():
    """The caller made the copies of every document of the member as large as they can be."""
    fields = {"title":"More","content":{"type":"doc","content":[{"type":"paragraph"}]}}
    id = request("POST", fields=fields, expected=201)["id"]
    request("POST", id, revision=1, params={"operation":"duplicate"}, expected=201)
    assert imported(json.dumps({"format":"fuzzypeanut-document","formatVersion":1,**fields}).encode())[0] < 300
    request("PUT", id, {**fields,"title":"Changed"}, 1)
    assert versions(id) == [2, 1]
    storage = "org.fuzzypeanut.documents.member-storage"
    revision = request(path="settings/server", admin=True)["revision"]
    change = lambda value: dict(requestId=str(uuid4()),revision=revision,values={storage:value})
    for value in (0, 10_001, "20", 1.5): request("PUT", path="settings/server", fields=change(value), admin=True, expected=400)
    request("PUT", path="settings/organization", fields={**change(20),"revision":request(path="settings/organization", admin=True)["revision"]}, admin=True, expected=400)
    request("PUT", path="settings/server", fields=change(20), expected=403)
    request("PUT", path="settings/server", fields=change(20), admin=True)
    assert request(path="settings/effective")["values"][storage] == dict(value=20,source="server")
    print("PASS copies never use up the space for documents, and only a server administrator sets it")

def settings():
    page = "org.fuzzypeanut.documents.page-setup"
    theme = "org.fuzzypeanut.documents.theme"
    personal = "settings/personal"
    def change(values, revision=0):
        return dict(requestId=str(uuid4()),revision=revision,values=values)
    payload = dict(title="Private title",content={"type":"doc","content":[{"type":"paragraph"}]})
    def blank():
        return request("POST", fields={**payload,"useDefaultPage":True}, expected=201)["id"]
    assert request(path=personal) == {"revision":0,"values":{}}
    section = dict(size="a4",orientation="landscape",margins=dict(top=72,bottom=72,left=72,right=72),color="#ffffff")
    split = {"type":"page_break","attrs":{"section":section}}
    mixed = {"type":"doc","content":[{"type":"paragraph"},split,{"type":"paragraph"}]}
    imported = request("POST",fields={**payload,"content":mixed},expected=201)
    assert request(id=imported["id"])["content"] == mixed
    section["orientation"] = "invalid"
    request("POST",fields={**payload,"content":mixed},expected=400)
    boundary = dict(id="s1234567890abcdef",actor=actor,kind="deletion",source="Author",time=1234)
    format_change = dict(id="s2345678901abcdef",actor=actor,kind="formatting",before=[dict(type="italic")],time=1234)
    text = dict(type="text",text="Changed",marks=[dict(type="bold"),dict(type="reviewChange",attrs=format_change)])
    first = dict(type="paragraph",attrs=dict(breakChange=boundary),content=[text])
    review = dict(type="doc",content=[first,dict(type="paragraph")])
    created = request("POST",fields={**payload,"content":review},expected=201)
    assert request(id=created["id"])["content"] == review
    request("POST",fields={**payload,"content":dict(type="doc",content=[first])},expected=400)
    request("POST",fields={**payload,"content":dict(type="doc",content=[first,dict(type="horizontal_rule")])},expected=400)
    row=dict(type="table_row",content=[dict(type="table_cell",content=[dict(type="paragraph")])])
    pending={**row,"attrs":dict(rowChange=boundary)}
    table=dict(type="doc",content=[dict(type="table",content=[pending,row])])
    table_id=request("POST",fields={**payload,"content":table},expected=201)["id"]
    request("PUT",path="sharing/"+table_id,fields={"recipient":other,"role":"editor"})
    pending["content"][0]["content"][0]["content"]=[dict(type="text",text="Unauthorized attribution")]
    request("PUT",table_id,{**payload,"content":table},1,who=other,expected=400)
    pending["content"][0]["content"][0].pop("content")
    request("PUT",path="sharing/"+table_id,fields={"recipient":other,"role":"revoked"})
    table["content"][0]["content"].pop()
    assert request(id=request("POST",fields={**payload,"content":table},expected=201)["id"])["content"] == table
    merged={**row,"content":[{**row["content"][0],"attrs":dict(rowspan=2)}]}
    table["content"][0]["content"].append(merged)
    request("POST",fields={**payload,"content":table},expected=400)
    table["content"][0]["content"][1]=row
    boundary["actor"] = other
    request("POST",fields={**payload,"content":table},expected=400)
    request("POST",fields={**payload,"content":review},expected=400)
    boundary["actor"] = actor
    format_change["before"] = [dict(type="image")]
    request("POST",fields={**payload,"content":review},expected=400)
    plain = dict(style="normal",align=None,indent=0,firstIndent=0,rightIndent=0,lineHeight=None,spaceBefore=None,spaceAfter=None)
    paper = dict(size="a4",orientation="portrait",margins=dict(top=72,bottom=72,left=72,right=72),color="#ffffff")
    pending = lambda digit, before, **extra: {**dict(id="s"+digit*16,actor=actor,kind="formatting",source=None,time=1234,before=before),**extra}
    shaded = dict(type="table_cell",attrs=dict(background="#ffeeaa",formatChange=pending("b",dict(background=None))),content=[dict(type="paragraph")])
    item = lambda **attrs: dict(type="list_item",content=[dict(type="paragraph",attrs=attrs)])
    boundary = dict(id="sdddddddddddddddd",actor=actor,kind="insertion",source=None,time=1234)
    structured = dict(type="doc",attrs=dict(page=paper,formatChange=pending("a",dict(page={**paper,"size":"letter"}))),content=[
        dict(type="paragraph",attrs=dict(align="center",formatChange=pending("c",{**plain,"list":dict(type="bullet_list",listStyle="disc",order=1)}))),
        dict(type="paragraph",attrs=dict(align="center",formatChange=pending("c",{**plain,"list":dict(type="bullet_list",listStyle="disc",order=1)}))),
        dict(type="bullet_list",content=[item(breakChange=boundary),item()]),
        dict(type="table",content=[dict(type="table_row",content=[shaded])]),
        dict(type="page_break",attrs=dict(section=paper,formatChange=pending("e",dict(page=paper)))), dict(type="paragraph")])
    structured["content"][0]["attrs"]["formatChange"]["before"]["text"] = dict(before=[],after=[dict(type="bold"),dict(type="fontSize",attrs=dict(size=16))])
    structured["content"][1]["attrs"]["formatChange"] = structured["content"][0]["attrs"]["formatChange"]
    structured_id = request("POST",fields={**payload,"content":structured},expected=201)["id"]
    assert request(id=structured_id)["content"] == structured
    def altered(edit):
        copy = json.loads(json.dumps(structured))
        edit(copy, copy["content"])
        return {**payload,"content":copy}
    first = lambda content: content[0]["attrs"]["formatChange"]
    for edit in (
        lambda doc, content: first(content)["before"].update(style="unknown"),
        lambda doc, content: first(content)["before"].pop("indent"),
        lambda doc, content: first(content)["before"].update(extra=1),
        lambda doc, content: first(content)["before"]["list"].update(type="table"),
        lambda doc, content: first(content)["before"].update(text=None),
        lambda doc, content: first(content)["before"]["text"].pop("before"),
        lambda doc, content: first(content)["before"]["text"].update(extra=[]),
        lambda doc, content: first(content)["before"]["text"].update(after=[dict(type="link",attrs=dict(href="https://example.org"))]),
        lambda doc, content: first(content)["before"]["text"].update(after=[dict(type="fontSize",attrs=dict(size="16;x"))]),
        lambda doc, content: first(content).update(kind="insertion"),
        lambda doc, content: first(content).update(actor=other),
        lambda doc, content: doc["attrs"]["formatChange"]["before"]["page"].pop("margins"),
        lambda doc, content: content[2]["content"].pop(),
        lambda doc, content: content[3]["content"][0]["content"][0]["attrs"]["formatChange"].update(before=dict(background="red;x")),
        lambda doc, content: content[4]["attrs"].update(section=None),
    ):
        request("POST",fields=altered(edit),expected=400)
    request("PUT",path="sharing/"+structured_id,fields={"recipient":other,"role":"editor"})
    # A peer cannot extend, rewrite or invent a decision in the author's name, but can decide it.
    extend = altered(lambda doc, content: content.append(dict(type="paragraph",attrs=dict(formatChange=first(content)))))
    rewrite = altered(lambda doc, content: [part["attrs"]["formatChange"]["before"].update(indent=36) for part in content[:2]])
    for fields in (extend, rewrite):
        request("PUT",structured_id,fields,1,who=other,expected=400)
    request("PUT",structured_id,altered(lambda doc, content: [part["attrs"].pop("formatChange") for part in content[:2]]),1,who=other)
    print("PASS paragraph, list, cell and page decisions keep valid previous properties and their author")
    print("PASS paragraph and row decisions and prior marks reject invalid styles and forged authors or text")
    existing = blank()
    assert request(id=existing)["content"] == payload["content"]
    org = change({page:dict(value="letter portrait 72 72 72 72 #ffffff")})
    request("PUT", path="settings/organization", fields=org, expected=403)
    request("PUT", path="settings/organization", fields=org, admin=True)
    assert request(id=blank())["content"]["attrs"]["page"]["size"] == "letter"
    # Files creates blank documents through the resources capability.
    def from_files(org="org-first"):
        made = request("POST", path="resources", fields={"title":"From Files"}, org=org, expected=201)["reference"]["id"]
        return request(id=made, org=org)["content"].get("attrs", {}).get("page", {}).get("size")
    assert from_files() == "letter"
    assert from_files("org-second") is None
    update = change({page:dict(value="a4 landscape 24 24 24 24 #ffffff"),theme:"dark"})
    saved = request("PUT", path=personal, fields=update)
    assert saved == request("PUT", path=personal, fields=update)
    request("PUT", path=personal, fields=change({theme:"light"}), expected=409)
    request("PUT", path=personal, fields={**update,"values":{theme:"light"}}, expected=409)
    assert request(path=personal, who=other)["values"] == {}
    assert request(path=personal, org="org-second")["values"] == {}
    chosen = blank()
    assert request(id=chosen)["content"]["attrs"]["page"]["size"] == "a4"
    server = change({page:dict(value="legal portrait 48 48 48 48 #ffffff",locked=True)})
    started = time.monotonic()
    request("PUT", path="settings/server", fields=server, admin=True)
    assert from_files() == from_files("org-second") == "legal"
    assert time.monotonic() - started <= 5
    print("PASS a server setting applies to new documents in both organizations within five seconds")
    request("PUT", path=personal, fields=change({page:None},1), expected=403)
    request("PUT", path="settings/organization", fields=change({page:None},1), admin=True, expected=403)
    assert request(id=blank())["content"]["attrs"]["page"]["size"] == "legal"
    assert request(id=chosen)["content"]["attrs"]["page"]["size"] == "a4"
    imported = request("POST",fields=payload,expected=201)
    assert request(id=imported["id"])["content"] == payload["content"]
    assert request(id=existing)["content"] == payload["content"]
    report = "settings/diagnosis/" + actor
    request(path=report, expected=403)
    request(path=report, admin=True, who=other, expected=403)
    diagnosis = request(path=report, admin=True)
    assert diagnosis == request(path="settings/effective")
    assert diagnosis["values"][page]["source"] == "server"
    assert diagnosis["values"][theme] == dict(value="dark",source="personal")
    assert "Private title" not in json.dumps(diagnosis)
    print("PASS settings grants, diagnosis, isolation, replay, locked defaults and unchanged existing/imported content")

def persisted():
    wait_for_documents()
    doc_id = (root/"persistent-id").read_text()
    assert request(id=doc_id)["title"] == "Second draft"
    assert request(id=doc_id, params={"revision":1})["title"] == "First draft"
    assert request(id=doc_id)["content"]["content"][0]["content"][0]["marks"][0]["type"] == "reviewChange"
    assert request(path=f"comments/{doc_id}")["items"][0]["thread"]["body"] == "Imported review"
    id = (root/"history-id").read_text()
    assert versions(id) == [27, 23, 21, 1]
    assert "Suggested" in json.dumps(request(id=id)["content"])
    assert request(path=f"draft-key/{doc_id}")["key"] == (root/"persistent-draft-key").read_text()
    print("PASS Documents, imported reviews, revision history and the draft protection key survive runtime restart")

def send(method, path, data, kind="application/json", timeout=100, who=actor, **params):
    """The status and the text of an answer. The connection must not end without one."""
    tls = ssl.create_default_context(cafile=root/"ca.crt")
    tls.load_cert_chain(root/"tls.crt",root/"tls.key")
    target = url.rsplit("/",1)[0] + "/" + path + ("?"+urlencode(params) if params else "")
    headers = {"Authorization":"Bearer "+token("org-first", who),"Content-Type":kind,"Idempotency-Key":str(uuid4())}
    try:
        answer = urlopen(Request(target, method=method, headers=headers, data=data), context=tls, timeout=timeout)
    except HTTPError as error:
        answer = error
    with answer:
        return answer.status, answer.read()

def imported(data):
    status, answer = send("POST", "imports", json.dumps(dict(name="large.fpdoc", contentType="application/json", size=len(data))).encode())
    assert status == 201, answer
    transfer = json.loads(answer)
    for offset in range(0, len(data), transfer["chunkSize"]):
        part = data[offset:offset + transfer["chunkSize"]]
        status, answer = send("PUT", "import", part, "application/octet-stream", id=transfer["id"], offset=offset, sha256=hashlib.sha256(part).hexdigest())
        assert status == 200, answer
    return send("POST", "import/complete", b"", id=transfer["id"])

def together(what, requests, allowed, needed):
    """Many at once. The service may refuse some for now, but only after a short wait, and not all of them."""
    def timed(args):
        started = time.monotonic()
        return *send(*args[:3], who=args[3] if len(args) > 3 else actor), time.monotonic() - started
    with ThreadPoolExecutor(len(requests)) as pool: answers = list(pool.map(timed, requests))
    print("MEASURE", what + ":", ", ".join(f"{status} in {took:.1f} s" for status, _, took in answers))
    statuses = [status for status, _, _ in answers]
    assert set(statuses) <= {*allowed, 503} and needed <= set(statuses), statuses
    assert all(took < 30 for _, _, took in answers), "an answer took too long"
    assert all(json.loads(answer)["code"] == "DOCUMENTS_UNAVAILABLE" for status, answer, _ in answers if status == 503)
    return [(status, answer) for status, answer, _ in answers if status in (200, 201)]

def heavy():
    """Large saves of two members at once. Also after requests that were given up, and after the database had stopped."""
    content = {"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":f"Paragraph {n}"}]} for n in range(40_000)]}
    data = json.dumps({"title":"Large","content":content}).encode()
    together("large saves of two members", [("POST", "documents", data, who) for who in (actor, other)] * 3, {201}, {201})
    # Many small values take the most memory in PostgreSQL, which has one limit for all applications.
    dense = {"type":"paragraph","attrs":dict.fromkeys(("indent","firstIndent","rightIndent","spaceBefore","spaceAfter","lineHeight"), 1)}
    dense = json.dumps({"title":"Dense","content":{"type":"doc","content":[dense] * 49_000}}, separators=(",",":")).encode()
    together("dense saves of two members", [("POST", "documents", dense, who) for who in (actor, other)] * 3, {201}, {201})
    assert send("POST", "documents", data)[0] == 201

def bounds():
    """Requests at the size limits. The harness gives the service the memory of its package."""
    wait_for_documents()
    text = lambda words: {"type":"paragraph","content":[{"type":"text","text":words}]}
    def fill(head, item, tail, size):
        return (head + item * ((size - len(head) - len(tail)) // len(item)) + tail).encode()
    small = request("POST", fields={"title":"Small","content":{"type":"doc","content":[text("One")]}}, expected=201)["id"]
    step = '{"version":0,"clientId":"%s","schemaVersion":2,"steps":[{"stepType":"replace","from":1,"to":1,"slice":{"content":[' % uuid4()
    for item in ['{"a":1},', '[],', '{"type":"text","text":"a"},']:
        push = ("POST", "collaboration/" + small, fill(step, item, '1]}}]}', 3_999_000))
        together("edits with many values", [push] * 3, {400, 413}, set())
        assert send(*push)[0] in (400, 413)
        save = ("POST", "documents", fill('{"title":"Many","content":{"type":"doc","content":[', item, '1]}}', 12_000_000))
        together("saves with many values", [save] * 2, {400, 413}, set())
        assert send(*save)[0] in (400, 413)
        status, answer = imported(fill('{"format":"fuzzypeanut-document","formatVersion":1,"title":"Many","content":{"type":"doc","content":[', item, '1]}}', 8_388_608))
        assert status in (413, 422), answer
    print("PASS requests with very many values are refused, and the service goes on")

    content = {"type":"doc","content":[text(f"Paragraph {n}") for n in range(40_000)]}
    data = json.dumps({"title":"Large","content":content}).encode()
    large = json.loads(together("large saves", [("POST", "documents", data)] * 3, {201}, {201})[0][1])["id"]
    heavy()
    opened = json.loads(together("large opens", [("GET", "documents?id=" + large, None)] * 8, {200}, {200})[0][1])
    assert opened["content"] == content and opened["title"] == "Large" and opened["role"] == "owner"
    assert request(id=large, params={"revision":1}, timeout=20)["content"] == content
    bundle = json.dumps(dict(format="fuzzypeanut-document", formatVersion=1, title="Large", content=content), separators=(",",":")).encode()
    status, answer = imported(bundle)
    assert status == 201, answer
    copy = json.loads(answer)["reference"]["id"]
    assert request(id=copy, timeout=20)["content"] == content
    status, answer = send("POST", "exports", json.dumps(dict(id=copy, contentType="application/vnd.fuzzypeanut.document+json")).encode())
    assert status == 201, answer
    export = json.loads(answer)
    answers = together("exports", [("GET", f"export/chunk?id={export['id']}&seq=0", None)] * 12, {200}, {200})
    part = base64.b64decode(json.loads(answers[0][1])["data"])
    assert export["chunks"] == 1 and json.loads(part) == {**json.loads(bundle), "title":json.loads(part)["title"], "comments":[]}
    # Content of another application is in files of version 2, which earlier releases refuse.
    element = {"type":"inserted_content","attrs":{"interface":"fp.content.provider","major":1,"provider":"org.example.sheets",
        "source":"Sheets","reference":"a-1","live":True,"alt":"Our costs","width":None,"outdated":False,"name":None,"takenAt":None,"table":None,"picture":None}}
    status, answer = imported(json.dumps(dict(format="fuzzypeanut-document", formatVersion=2, title="Inserted", content={"type":"doc","content":[element]})).encode())
    assert status == 201, answer
    inserted = json.loads(answer)["reference"]["id"]
    status, answer = send("POST", "exports", json.dumps(dict(id=inserted, contentType="application/vnd.fuzzypeanut.document+json")).encode())
    assert status == 201, answer
    status, answer = send("GET", f"export/chunk?id={json.loads(answer)['id']}&seq=0", None)
    assert status == 200, answer
    file = json.loads(base64.b64decode(json.loads(answer)["data"]))
    assert file["formatVersion"] == 2 and file["content"]["content"] == [element]
    print("PASS a file with content of another application keeps it and has version 2")
    # Numbers that grow when PostgreSQL writes them out.
    number = lambda text: ('{"title":"Number","content":{"type":"doc","content":[{"type":"paragraph","attrs":{"indent":%s}}]}}' % text).encode()
    assert send("POST", "documents", number("0e-16000"))[0] == 400
    status, answer = send("POST", "documents", number("1e-300"))
    assert status == 201, answer
    assert request(id=json.loads(answer)["id"])["content"]["content"][0]["attrs"]["indent"] == 1e-300
    step = {"stepType":"replace","from":1,"to":1,"slice":{"content":[{"type":"text","text":"a"}]}}
    push = json.dumps(dict(version=0, clientId=str(uuid4()), schemaVersion=2, steps=[{**step,"ignored":"number"}]))
    assert send("POST", "collaboration/" + small, push.replace('"number"', "0e-16000").encode())[0] == 400
    assert send("POST", "collaboration/" + small, push.replace('"number"', "1e-300").encode())[0] == 200
    assert len(request(path="collaboration/" + small, params={"version":0})["steps"]) == 1
    print("PASS stored numbers keep a bounded length")

    # The largest images, many at once and after other large requests.
    pixels = b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR" + (1000).to_bytes(4, "big") * 2 + bytes(12_000_000)
    image = {"type":"image","attrs":{"src":"data:image/png;base64," + base64.b64encode(pixels).decode()}}
    data = json.dumps({"title":"Image","content":{"type":"doc","content":[{"type":"paragraph","content":[image]}]}}).encode()
    status, answer = send("POST", "documents", data)
    assert status == 201, answer
    large = json.loads(answer)["id"]
    save, load = ("POST", "documents", data), ("GET", "documents?id=" + large, None)
    together("images", [save, load] * 8, {200, 201}, {200})
    assert send(*save)[0] == 201 and send(*load)[0] == 200
    print("PASS large documents are saved, opened, imported and exported within the memory of the service")

def stalled():
    """Clients that ask for a large document and do not read the answer hold its memory only while nobody waits for it."""
    import socket
    pixels = b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR" + (1000).to_bytes(4, "big") * 2 + bytes(12_000_000)
    image = {"type":"image","attrs":{"src":"data:image/png;base64," + base64.b64encode(pixels).decode()}}
    fields = {"title":"Stalled","content":{"type":"doc","content":[{"type":"paragraph","content":[image]}]}}
    id = request("POST", fields=fields, expected=201, timeout=60)["id"]
    request("PUT", path="sharing/" + id, fields={"recipient":other,"role":"viewer"})
    tls = ssl.create_default_context(cafile=root/"ca.crt")
    tls.load_cert_chain(root/"tls.crt", root/"tls.key")
    def ask(who):
        client = socket.create_connection(("client", 8080), timeout=60)
        client.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 65536)
        client = tls.wrap_socket(client, server_hostname="client")
        client.sendall(f"GET {url.split('8080')[1]}?id={id} HTTP/1.1\r\nHost: client\r\nAuthorization: Bearer {token('org-first', who)}\r\n\r\n".encode())
        assert b" 200 " in client.recv(1024)
        return client
    clients, started = [ask(actor), ask(other)], time.monotonic()
    # The time also counts what the connections hold on their way.
    while (status := send("GET", "documents?id=" + id, None)[0]) == 503:
        assert time.monotonic() - started < 150, "the clients kept their answers"
        time.sleep(1)
    assert status == 200 and time.monotonic() - started > 30, (status, time.monotonic() - started)
    for client in clients: client.close()
    print("PASS a client that does not read its answer loses it to a request that waits")

def abandoned():
    """The caller holds a lock on the table. Eight members ask for their documents, and leave before there is an answer."""
    def ask(_):
        try: request(timeout=4)
        except (OSError, AssertionError): pass
    with ThreadPoolExecutor(8) as pool: list(pool.map(ask, range(8)))

def stopped():
    """The caller stops the database while this request waits in it."""
    started = time.monotonic()
    request(expected=503, timeout=100)
    waited = time.monotonic() - started
    assert 50 < waited < 80, waited

def waited(expected):
    """The caller holds a lock on the document for longer than a proof lives, and shares it with a group."""
    star = "stars/" + (root/"persistent-id").read_text()
    started = time.monotonic()
    with ThreadPoolExecutor() as pool:
        owned = pool.submit(request, "PUT", path=star, timeout=20)
        shared = pool.submit(request, "PUT", path=star, who=other, expected=expected, timeout=20)
        assert owned.result() == {"starred":True}
        answer = shared.result()
    assert time.monotonic() - started > 4, "the document was not locked"
    if expected == 200:
        print("PASS the owner and a direct editor keep their access when their proof expired during a wait")
        return
    # Authorization was asked before the wait, so the answer is about the member and not about an old proof.
    assert answer["code"] == "DOCUMENT_NOT_FOUND"
    # A proof that ran out on the way, or that is not valid yet for Authorization, says nothing about the member.
    now = int(time.time())
    for proof in ({"exp":now-1}, {"iat":now+3,"nbf":now+3,"exp":now+8}):
        assert request(proof=proof, expected=503)["code"] == "DOCUMENTS_UNAVAILABLE"
    print("PASS a group without access gives none, also after a wait")

def star():
    request("PUT", path="stars/" + (root/"persistent-id").read_text(), timeout=30)

def groups():
    """The caller shared a document with more groups than Authorization is asked for at once."""
    for view in ("shared", "recent"):
        request(path="library", params={"view":view}, who=other)
    print("PASS many shared groups do not end the lists of other members")

def audited():
    """The next start of the service delivers its audit records to the stub below."""
    config = json.loads((root/"application.json").read_text())
    write("application.json", {**config, "organization":"org-first",
        "audit":{"origin":"https://fp-client:8444", "issuer":"documents", "key":encoded((root/"readiness.pk8").read_bytes())}})

def audit():
    """Platform Audit, which never takes the oldest record."""
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    never = []
    class Stub(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        def log_message(self, *_): pass
        def do_POST(self):
            event = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            never[:] = never or [event["id"]]
            answer = b"{}"
            self.send_response(409 if event["id"] in never else 201)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(answer)))
            self.end_headers()
            self.wfile.write(answer)
    server = ThreadingHTTPServer(("", 8444), Stub)
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(root/"tls.crt", root/"tls.key")
    server.socket = tls.wrap_socket(server.socket, server_side=True)
    server.serve_forever()

if __name__ == "__main__":
    {"prepare":prepare,"crud":test,"persisted":persisted,"bounds":bounds,"heavy":heavy,"aged":aged,"full":full,"room":room,"losses":removed_at_once,"stalled":stalled,"abandoned":abandoned,"stopped":stopped,"star":star,"groups":groups,"audited":audited,"audit":audit,"limits":lambda: limits(sys.argv[2]),"waited":lambda: waited(int(sys.argv[2]))}[sys.argv[1]]()
