"""Check the synthetic fidelity corpus in a disposable Writer container."""
from pathlib import Path
from subprocess import run
from tempfile import TemporaryDirectory
from xml.etree.ElementTree import fromstring
from zipfile import ZipFile
import re

fixtures = Path(__file__).parent / "fidelity"
with TemporaryDirectory() as directory:
    for extension, target in [("odt", "docx:Office Open XML Text"), ("docx", "odt")]:
        out = Path(directory) / extension
        out.mkdir()
        inputs = sorted(fixtures.glob("*." + extension))
        assert len(inputs) == (12 if extension == "docx" else 11)
        for fmt in ("pdf", target):
            run(["libreoffice", "--headless", "--convert-to", fmt, "--outdir", out, *inputs], check=True)
        for file in inputs:
            pdf = (out / file.with_suffix(".pdf").name).read_bytes()
            sizes = re.findall(rb"/MediaBox\s*\[([^]]+)\]", pdf)
            assert sizes
            if file.stem == "sections":
                assert len(sizes) == 2
                assert [round(float(value)) for size in sizes for value in size.split()[2:]] == [612,792,842,595]
            if file.stem == "merged":
                assert len(sizes) >= 2
            if file.stem == "structure":
                assert [round(float(value)) for size in sizes for value in size.split()[2:]] == [612,792,842,595]
            print("PASS", file.name, len(sizes), "rendered page(s)")
        other = target.split(":")[0]
        with ZipFile(out / ("threads." + other)) as package:
            raw = package.read("word/comments.xml" if other == "docx" else "content.xml")
            assert "Confirmed." in "".join(fromstring(raw).itertext())
            if other == "odt":
                assert b"parent-name" in raw
            elif (b"paraIdParent" not in package.read("word/commentsExtended.xml")):
                print("LIMIT Writer retained reply text but flattened the ODT thread in DOCX")
        with ZipFile(out / ("changes." + other)) as package:
            raw = package.read("word/document.xml" if other == "docx" else "content.xml")
            markers = {node.tag.split("}")[-1] for node in fromstring(raw).iter()}
            required = {"ins","del","rPrChange"} if other == "docx" else {"insertion","deletion","format-change"}
            assert required <= markers, required - markers
            print("PASS", extension, "to", other, "kept paragraph and formatting change markers")
        with ZipFile(out / ("breaks." + other)) as package:
            raw = package.read("word/document.xml" if other == "docx" else "content.xml")
            tags = [node.tag.split("}")[-1] for node in fromstring(raw).iter()]
            names = ("ins", "del") if other == "docx" else ("insertion", "deletion")
            assert [tags.count(name) for name in names] == [2, 3], "lost a heading, paragraph or list item break"
            print("PASS", extension, "to", other, "kept every split and joined heading, paragraph and list item")
        with ZipFile(out / ("merged." + other)) as package:
            raw = package.read("word/document.xml" if other == "docx" else "content.xml")
            assert (b"tblHeader" if other == "docx" else b"table-header-rows") in raw

    saved = Path(directory) / "resaved"
    saved.mkdir()
    run(["libreoffice", "--headless", "--convert-to", "docx:Office Open XML Text",
         "--outdir", saved, fixtures / "rows.docx", fixtures / "properties.docx", fixtures / "styles.docx"], check=True)
    with ZipFile(saved / "styles.docx") as package:
        xml = fromstring(package.read("word/document.xml"))
        assert len(xml.findall(".//{*}pPrChange/{*}pPr/{*}pStyle")) == 1
        assert package.read("word/styles.xml").count(b"FuzzyPeanut text ") == 2
        print("PASS Writer retained both paragraph styles of a tracked style change on DOCX save")
    with ZipFile(saved / "properties.docx") as package:
        xml = fromstring(package.read("word/document.xml"))
        assert len(xml.findall(".//{*}pPrChange")) == 5
        print("PASS Writer retained every paragraph formatting decision on DOCX save")
        if not xml.findall(".//{*}sectPrChange") or not xml.findall(".//{*}tcPrChange"):
            print("LIMIT Writer discarded page setup and cell color decisions on DOCX save")
    with ZipFile(saved / "rows.docx") as package:
        xml = fromstring(package.read("word/document.xml"))
        assert ["".join(row.itertext()) for row in xml.findall(".//{*}tr")] == ["Kept","Inserted","Deleted"]
        if not all(xml.findall(".//{*}trPr/{*}"+kind) for kind in ["ins","del"]):
            print("LIMIT Writer discarded pending row markers on DOCX save")
        else:
            print("PASS Writer retained pending row markers on DOCX save")
