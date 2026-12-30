"""Build a signed development bundle from local, digest-pinned Documents artifacts."""
import argparse
import base64
from hashlib import sha256
import json
from pathlib import Path
import re
import subprocess
import tempfile

parser = argparse.ArgumentParser()
parser.add_argument("blobs", type=Path)
parser.add_argument("image")
parser.add_argument("frontend", type=Path)
parser.add_argument("key", type=Path)
parser.add_argument("manifest", type=Path)
parser.add_argument("--version", default="1.0.0-dev.1")
parser.add_argument("--key-id", default="org.fuzzypeanut.documents-fixture-key")
args = parser.parse_args()

repository, separator, digest = args.image.partition("@")
if not separator or not re.fullmatch(r"sha256:[a-f0-9]{64}", digest):
    parser.error("provide an exact OCI manifest reference")

def verify_blob(path):
    if path.is_symlink() or not path.is_file() or sha256(path.read_bytes()).hexdigest() != path.name:
        parser.error(f"missing or invalid content-addressed blob: {path.name}")


verify_blob(args.blobs / digest[7:])


def stage(path):
    content = path.read_bytes()
    digest = sha256(content).hexdigest()
    blob = args.blobs / digest
    if blob.exists() or blob.is_symlink():
        verify_blob(blob)
    else:
        with blob.open("xb") as output:
            output.write(content)
    return "sha256:" + digest

plugin = "org.fuzzypeanut.documents"
action = plugin + ".personal"
health = {"path":"/health", "timeoutSeconds":2, "periodSeconds":10}
manifest = {
    "schemaVersion": "1.0.0", "id": plugin, "name": "Documents",
    "description": "Write and manage personal documents.",
    "publisher": "org.fuzzypeanut", "version": args.version,
    "license": "Apache-2.0", "category": "application",
    "platform": ">=1.0.0 <2.0.0", "sdks": {"rust": ">=0.1.0 <0.2.0", "typescript": ">=0.1.0 <0.2.0"},
    "dependencies": [{"id":"org.fuzzypeanut.files","range":">=1.0.0-dev.16 <2.0.0","optional":False}],
    "capabilities": {"provided": [{"id":plugin+".resources","version":"1.0.0","route":"personal",
        "contract":{"path":"/office-resources.openapi.json","digest":stage(Path(__file__).with_name("office-resources.openapi.json"))}}], "consumed": [
        {"id":"fp.content.provider","range":">=1.0.0 <2.0.0","providers":"many","optional":True,
        "contract":{"path":"/fp.content.provider-1.0.0.openapi.json","digest":stage(Path(__file__).with_name("fp.content.provider-1.0.0.openapi.json"))}},
        {"id":"fp.ai.text-generation","range":">=1.0.0 <2.0.0","providers":"one","optional":True,
        "contract":{"path":"/fp.ai.text-generation-1.0.0.openapi.json","digest":stage(Path(__file__).with_name("fp.ai.text-generation-1.0.0.openapi.json"))}}]},
    "settings": [
        {
            "id": "org.fuzzypeanut.documents.page-setup",
            "title": "Default page setup",
            "description": "New documents only. Enter paper size, orientation, four margins in points (top, right, bottom, left) and color. Example: letter portrait 72 72 72 72 #ffffff.",
            "levels": [
                "server",
                "organization",
                "personal"
            ],
            "type": "text",
            "rule": "override"
        },
        {
            "id": "org.fuzzypeanut.documents.member-storage",
            "title": "Document space of each member",
            "description": "In GiB, from 1 to 10000. Without a value it is 10. At the limit a member cannot store new documents. Deleted documents count, versions in the history do not.",
            "levels": [
                "server"
            ],
            "type": "number"
        },
        {
            "id": "org.fuzzypeanut.documents.library-layout",
            "title": "Library layout",
            "description": "Show the document library as a grid or a list.",
            "levels": [
                "personal"
            ],
            "type": "choice",
            "choices": [
                "grid",
                "list"
            ]
        },
        {
            "id": "org.fuzzypeanut.documents.theme",
            "title": "Editor theme",
            "description": 'Use a light or dark editor, or "system" to follow the workspace theme.',
            "levels": [
                "personal"
            ],
            "type": "choice",
            "choices": [
                "system",
                "light",
                "dark"
            ]
        },
        {
            "id": "org.fuzzypeanut.documents.zoom",
            "title": "Zoom",
            "description": "Enter fit or a scale between 0.1 and 5. A scale of 1 is 100%.",
            "levels": [
                "personal"
            ],
            "type": "text"
        },
        {
            "id": "org.fuzzypeanut.documents.show-ruler",
            "title": "Show ruler",
            "description": "Show the ruler above the page.",
            "levels": [
                "personal"
            ],
            "type": "boolean"
        },
        {
            "id": "org.fuzzypeanut.documents.show-outline",
            "title": "Show outline",
            "description": "Show the document outline beside the page.",
            "levels": [
                "personal"
            ],
            "type": "boolean"
        },
        {
            "id": "org.fuzzypeanut.documents.show-word-count",
            "title": "Word count",
            "description": "Show the word count while typing.",
            "levels": [
                "personal"
            ],
            "type": "boolean"
        },
        {
            "id": "org.fuzzypeanut.documents.spellcheck",
            "title": "Spelling",
            "description": "Check spelling with the browser while typing.",
            "levels": [
                "personal"
            ],
            "type": "boolean"
        }
    ],
    "permissions": {"definitions": [{"id":action,"description":"Manage your own documents in this organization"}],
                    "requests": [{"id":action,"optional":False}]},
    "services": [{"id":"api","image":{"repository":repository,"digest":digest},"port":8080,
                  "health":{"liveness":health,"readiness":health},"resources":{"cpuMillis":500,"memoryMiB":384},
                  "storage":{"database":True},"audit":True,"migration":{"targetRevision":"0010","mode":"expand"}}],
    "registrations": {"navigation":{"version":"1.0.0","parent":"org.fuzzypeanut.files"},
                      "contributions":[{"id":"open-editor","point":"org.fuzzypeanut.files.office-editors",
                                        "version":"1.0.0","handler":"open-editor","label":"Open in Documents",
                                        "order":100,"permission":action,"context":[]}],
                      "routes":[{"id":"personal","prefix":"/api/v1/plugins/" + plugin,"service":"api",
                                 "methods":["GET","POST","PUT","DELETE"],"permission":action,
                                 "contract":{"path":"/documents.openapi.json","digest":stage(Path(__file__).with_name("documents.openapi.json"))}}],
                      "resourceTypes":[]},
    "events":{"published":[],"subscribed":[]},
    "upgrade":{"from":">=1.0.0-dev.1 <2.0.0","strategy":"compatible"},
    "frontend":{"entrypoint":"/main.js","mountApi":">=1.0.0 <2.0.0",
                "assets":[{"path":"/main.js","digest":stage(args.frontend)}]},
    "integrity":{"keyId":args.key_id},
}
canonical = json.dumps(manifest, sort_keys=True, separators=(",", ":")).encode()
# Ed25519's one-shot OpenSSL provider requires a regular file for its input.
with tempfile.NamedTemporaryFile() as payload:
    payload.write(canonical)
    payload.flush()
    signature = subprocess.check_output(
        ["openssl","pkeyutl","-sign","-rawin","-inkey",str(args.key),"-in",payload.name],
    )
manifest["integrity"]["signature"] = base64.urlsafe_b64encode(signature).decode().rstrip("=")
with args.manifest.open("x") as output:
    json.dump(manifest, output)
