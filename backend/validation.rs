use std::{borrow::Cow, collections::HashMap};
use crate::json::Tree;

const MAX_NODES: usize = 100_000;
const MAX_IMAGE_BYTES: usize = 15 * 1024 * 1024;

fn allowed_fields(object: &[(Cow<str>, Tree)], keys: &[&str]) -> bool {
    object.iter().all(|(key, _)| keys.contains(&&**key))
}

fn short_text(value: &Tree, limit: usize) -> bool {
    value.as_str().is_some_and(|text| text.len() <= limit && !text.contains('\0'))
}

fn number(value: &Tree, minimum: f64, maximum: f64) -> bool {
    value.as_f64().is_some_and(|n| (minimum..=maximum).contains(&n))
}

fn color(value: &Tree) -> bool {
    value.as_str().is_some_and(|text| {
        if text.len() > 80 || text.is_empty() { return false; }
        if let Some(hex) = text.strip_prefix('#') {
            return [3, 4, 6, 8].contains(&hex.len()) && hex.bytes().all(|b| b.is_ascii_hexdigit());
        }
        if text.bytes().all(|b| b.is_ascii_alphabetic()) { return true; }
        ["rgb(", "rgba(", "hsl(", "hsla("].into_iter().any(|prefix| {
            text.strip_prefix(prefix).and_then(|tail| tail.strip_suffix(')'))
                .is_some_and(|args| !args.is_empty() && args.bytes().all(|b| b.is_ascii_digit() || b" %.,/".contains(&b)))
        })
    })
}

fn choice(value: &Tree, values: &[&str]) -> bool {
    value.as_str().is_some_and(|text| values.contains(&text))
}

fn image(value: &Tree) -> bool {
    let Some((mime, data)) = value.as_str().and_then(|source| source.split_once(";base64,")) else { return false; };
    if mime != "data:image/png" || data.len() > MAX_IMAGE_BYTES.div_ceil(3) * 4 { return false; }
    let decoded = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, data);
    decoded.is_ok_and(|data| {
        if data.len() > MAX_IMAGE_BYTES || !data.starts_with(b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR") {
            return false;
        }
        let Some(dimensions) = data.get(16..24) else { return false; };
        let width = u32::from_be_bytes(dimensions[0..4].try_into().expect("four PNG width bytes"));
        let height = u32::from_be_bytes(dimensions[4..8].try_into().expect("four PNG height bytes"));
        (1..=6000).contains(&width) && (1..=6000).contains(&height)
            && u64::from(width) * u64::from(height) <= 16_000_000
    })
}

pub(super) fn page(value: &Tree) -> bool {
    value.as_object().is_some_and(|obj| obj.iter().all(|(key, value)| match &**key {
        "size" => choice(value, &["letter","legal","tabloid","statement","executive","a3","a4","a5","b5"]),
        "orientation" => choice(value, &["portrait","landscape"]),
        "color" => color(value),
        "margins" => value.as_object().is_some_and(|obj| allowed_fields(obj, &["left","right","top","bottom"])
            && obj.iter().all(|(_, n)| number(n, 0.0, 1000.0))),
        _ => false,
    }))
}

fn header_footer(value: &Tree) -> bool {
    value.as_object().is_some_and(|obj| obj.iter().all(|(key, value)| match &**key {
        "header" | "footer" | "firstHeader" | "firstFooter" =>
            value.as_object().is_some_and(|obj| allowed_fields(obj, &["left","center","right"])
                && obj.iter().all(|(_, text)| short_text(text, 1000))),
        "differentFirstPage" => value.is_boolean(),
        "startNumber" => value.as_u64().is_some_and(|number| number <= 100_000),
        "headerMargin" | "footerMargin" => number(value, 0.0, 1000.0),
        _ => false,
    }))
}

fn safe_link(value: &Tree) -> bool {
    value.as_str().is_some_and(|text| text.len() <= 2048 && !text.chars().any(char::is_control) &&
        (text.starts_with('#') || ["https:", "http:", "mailto:", "tel:"].iter().any(|scheme| text.starts_with(scheme))))
}

// The properties that rejecting a tracked formatting change restores.
fn previous_properties(kind: &str, value: &Tree) -> bool {
    let Some(object) = value.as_object() else { return false; };
    match kind {
        "paragraph" => {
            let list = &value["list"];
            // The text formatting that the previous and the proposed paragraph style supply.
            let text = value.get("text");
            let formats = |value: &Tree| value.is_array() && attribute("reviewChange", "before", value);
            let keys = ["style","align","indent","firstIndent","rightIndent","lineHeight","spaceBefore","spaceAfter"];
            keys.iter().all(|key| value.get(key).is_some_and(|value| attribute(kind, key, value)))
                && object.iter().all(|(key, _)| keys.contains(&&**key) || key == "list" || key == "text")
                && text.is_none_or(|text| text.as_object().is_some_and(|text| text.len() == 2)
                    && formats(&text["before"]) && formats(&text["after"]))
                && (list.is_null() || list.as_object().is_some_and(|list| allowed_fields(list, &["type","listStyle","order"]))
                    && choice(&list["type"], &["bullet_list","ordered_list"])
                    && ["listStyle","order"].iter().all(|key| attribute("ordered_list", key, &list[*key])))
        },
        "table_cell" | "table_header" => object.len() == 1 && value.get("background")
            .is_some_and(|value| value.is_null() || color(value)),
        "doc" | "page_break" => object.len() == 1 && value.get("page").is_some_and(full_page),
        _ => false,
    }
}

fn full_page(value: &Tree) -> bool {
    page(value) && value.as_object().is_some_and(|value| value.len() == 4)
        && value["margins"].as_object().is_some_and(|margins| margins.len() == 4)
}

fn format_change(kind: &str, value: &Tree) -> bool {
    let Some(object) = value.as_object() else { return false; };
    value["kind"] == "formatting" && ["actor","id","time"].into_iter().all(|key| !value[key].is_null())
        && object.iter().all(|(key, field)| if key == "before" { field.is_null() || previous_properties(kind, field) }
            else { attribute("reviewChange", key, field) })
}

fn attributes(kind: &str, value: &Tree) -> bool {
    value.as_object().is_some_and(|obj| obj.iter().all(|(key, value)| attribute(kind, key, value)))
}

fn attribute(kind: &str, key: &str, value: &Tree) -> bool {
    match (kind, key) {
        ("doc", "page") => page(value),
        ("page_break", "section") => value.is_null() || page(value),
        ("doc", "headerFooter") => header_footer(value),
        ("paragraph","breakChange") | ("table_row","rowChange") => value.is_null() || (
            choice(&value["kind"], &["insertion","deletion"]) && value["before"].is_null()
            && ["actor","id","time"].into_iter().all(|key| !value[key].is_null())
            && attributes("reviewChange",value)),
        ("doc" | "page_break" | "paragraph" | "table_cell" | "table_header", "formatChange") =>
            value.is_null() || format_change(kind, value),
        ("paragraph", "style") => choice(value, &["normal","title","subtitle","h1","h2","h3","h4","h5","h6"]),
        ("paragraph", "align") => value.is_null() || choice(value, &["left","right","center","justify"]),
        ("paragraph", "indent" | "firstIndent" | "rightIndent" | "spaceBefore" | "spaceAfter") =>
            value.is_null() || number(value, -2000.0, 2000.0),
        ("paragraph", "lineHeight") => value.is_null() || number(value, 0.5, 10.0),
        ("image", "src") => image(value),
        ("image", "alt" | "title") | ("link", "title") => value.is_null() || short_text(value, 2048),
        ("image", "width" | "height") => value.is_null() || number(value, 1.0, 10_000.0),
        ("image", "wrap") => choice(value, &["inline","left","right","block"]),
        ("bullet_list" | "ordered_list", "listStyle") => short_text(value, 32)
            && value.as_str().is_some_and(|name| name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')),
        ("ordered_list", "order") => value.as_u64().is_some_and(|order| order <= 100_000),
        ("list_item", "checked") => value.is_boolean(),
        ("table_cell" | "table_header", "colspan" | "rowspan") => value.as_u64().is_some_and(|n| (1..=100).contains(&n)),
        ("table_cell" | "table_header", "colwidth") => value.is_null() || value.as_array()
            .is_some_and(|widths| widths.len() <= 100 && widths.iter().all(|width| number(width, 1.0, 10_000.0))),
        ("table_cell" | "table_header", "background") => value.is_null() || color(value),
        ("reviewChange", "id") => value.as_str().is_some_and(|id| id.len() == 17 && id.starts_with('s') && id[1..].bytes().all(|b| b.is_ascii_hexdigit())),
        ("reviewChange", "actor") => value.as_str().and_then(|id| uuid::Uuid::parse_str(id).ok()).is_some_and(|id| !id.is_nil()),
        ("reviewChange", "time") => value.as_u64().is_some_and(|time| time <= 253_402_300_799_999),
        ("reviewChange", "kind") => choice(value, &["insertion","deletion","formatting"]),
        ("reviewChange", "before") => value.is_null() || value.as_array().is_some_and(|marks| {
            marks.len() <= 10 && marks.iter().all(|mark| {
                let Some(kind) = mark["type"].as_str() else {return false;};
                if !matches!(kind,"bold"|"italic"|"underline"|"strike"|"fontFamily"|"fontSize"|"color"|"highlight"|"superscript"|"subscript") ||
                    !mark.as_object().is_some_and(|obj| allowed_fields(obj,&["type","attrs"])) {return false;}
                let required = matches!(kind,"fontFamily"|"fontSize"|"color"|"highlight");
                (!required || mark["attrs"].as_object().is_some_and(|obj| obj.len()==1))
                    && mark.get("attrs").is_none_or(|attrs| attributes(kind,attrs))
            })
        }),
        ("reviewChange", "source") => value.is_null() || short_text(value, 256),
        ("link", "href") => safe_link(value),
        ("fontFamily", "family") => short_text(value, 128) && value.as_str()
            .is_some_and(|text| text.chars().all(|c| c.is_alphanumeric() || " ._-".contains(c))),
        ("fontSize", "size") => number(value, 1.0, 400.0),
        ("color" | "highlight", "color") => color(value),
        _ => false,
    }
}

const BLOCKS: &[&str] = &["paragraph","horizontal_rule","bullet_list","ordered_list","table","page_break"];
const INLINE: &[&str] = &["text","hard_break","image"];
const MARKS: &[&str] = &["link","bold","italic","underline","strike","superscript","subscript","fontFamily","fontSize","color","highlight","reviewChange"];

fn nodes(value: &Tree, allowed: &[&str], depth: usize, count: &mut usize) -> bool {
    *count += 1;
    if depth > 48 || *count > MAX_NODES { return false; }
    let Some(object) = value.as_object() else { return false; };
    let Some(kind) = value["type"].as_str() else { return false; };
    if !allowed.contains(&kind) || !allowed_fields(object, &["type","attrs","content","marks","text"])
        || value.get("attrs").is_some_and(|value| !attributes(kind, value)) { return false; }
    if kind == "page_break" && value["attrs"]["section"].is_null() && !value["attrs"]["formatChange"].is_null() { return false; }
    if kind == "image" && value["attrs"]["src"].is_null() || kind == "link" && value["attrs"]["href"].is_null() {
        return false;
    }
    if MARKS.contains(&kind) {
        return allowed_fields(object, &["type","attrs"]) && (kind != "reviewChange" ||
            ["id","actor","time","kind"].into_iter().all(|key| !value["attrs"][key].is_null()));
    }
    if value.get("marks").is_some_and(|marks| !INLINE.contains(&kind) || !marks.as_array()
        .is_some_and(|marks| marks.len() <= 12 && marks.iter().all(|mark| nodes(mark, MARKS, depth + 1, count)) &&
            marks.iter().filter(|mark| mark["type"] == "reviewChange").count() <= usize::from(kind == "text"))) {
        return false;
    }
    if kind == "text" {
        return value.get("content").is_none() && value.get("text").is_some_and(|text| short_text(text, crate::MAX_CONTENT));
    }
    if value.get("text").is_some() { return false; }
    let children: &[&str] = match kind {
        "doc" | "list_item" | "table_cell" | "table_header" => BLOCKS,
        "paragraph" => INLINE,
        "bullet_list" | "ordered_list" => &["list_item"],
        "table" => &["table_row"],
        "table_row" => &["table_cell","table_header"],
        _ => &[],
    };
    match value.get("content") {
        None => matches!(kind, "paragraph" | "horizontal_rule" | "page_break" | "hard_break" | "image"),
        Some(content) => content.as_array().is_some_and(|items| !children.is_empty()
            && (kind == "paragraph" || !items.is_empty())
            && (kind != "table" || !items.iter().any(|row| !row["attrs"]["rowChange"].is_null()) ||
                items.iter().all(|row| row["content"].as_array().is_some_and(|cells|
                    cells.iter().all(|cell| cell["attrs"]["rowspan"].is_null() || cell["attrs"]["rowspan"]==1_i64))))
            // A pending break at the end of a list item joins the next item.
            && (!matches!(kind, "bullet_list" | "ordered_list") || items.last().and_then(|item| item["content"].as_array())
                .and_then(|blocks| blocks.last()).is_none_or(|block| block["attrs"]["breakChange"].is_null()))
            && items.iter().enumerate().all(|(i,node)| {
                nodes(node, children, depth + 1, count) &&
                    (node["attrs"]["breakChange"].is_null() ||
                        items.get(i+1).map_or(kind == "list_item", |next| next["type"]=="paragraph"))
            })),
    }
}

/// Whether the text can contain a review change. Only then does the previous content matter to `review_transition`. A
/// change that hides from this counts as a new one, so its author must be the member.
pub(super) fn mentions_review(source: &str) -> bool { source.contains("\"actor\"") }

pub(super) fn document(value: &Tree) -> bool {
    nodes(value, &["doc"], 0, &mut 0)
}

// Review authorship is bound to the verified request actor. A collaborator may
// shorten, decide or reformat an existing change without claiming its authorship.
pub(super) fn review_transition(before: Option<&Tree>, after: &Tree, actor: uuid::Uuid) -> bool {
    fn row_text(node: &Tree, text: &mut String) {
        if let Some(value) = node["text"].as_str() { text.push_str(value); }
        if let Some(children) = node["content"].as_array() {
            for child in children { row_text(child, text); }
        }
    }
    fn collect<'a>(node: &'a Tree<'a>, found: &mut HashMap<&'a str, (&'a Tree<'a>, String, &'static str)>) -> bool {
        let formatting=&node["attrs"]["formatChange"];
        if !formatting.is_null() {
            let Some(id)=formatting["id"].as_str() else {return false;};
            // One decision may cover several nodes. Count them so a peer cannot extend it.
            let entry=found.entry(id).or_insert_with(|| (formatting,String::new(),"formatChange"));
            if entry.0!=formatting || entry.2!="formatChange" {return false;}
            entry.1.push('.');
        }
        let property=if node["type"]=="table_row" {"rowChange"} else {"breakChange"};
        let boundary=&node["attrs"][property];
        if !boundary.is_null() {
            let Some(id)=boundary["id"].as_str() else {return false;};
            let mut text=String::new();
            if property=="rowChange" {row_text(node,&mut text);}
            if found.insert(id,(boundary,text,property)).is_some() {return false;}
        }
        if let Some(mark) = node["marks"].as_array().and_then(|marks| marks.iter().find(|mark| mark["type"] == "reviewChange")) {
            let attrs = &mark["attrs"];
            let Some(id) = attrs["id"].as_str() else { return false; };
            let entry = found.entry(id).or_insert_with(|| (attrs, String::new(), "text"));
            if entry.0 != attrs || entry.2 != "text" { return false; }
            entry.1.push_str(node["text"].as_str().unwrap_or_default());
        }
        node["content"].as_array().is_none_or(|content| content.iter().all(|child| collect(child, found)))
    }
    let mut previous = HashMap::new();
    let mut next = HashMap::new();
    if !before.is_none_or(|node| collect(node, &mut previous)) || !collect(after, &mut next) {
        return false;
    }
    next.into_iter().all(|(id, (attributes, text, structural))| {
        let owned = attributes["actor"].as_str().and_then(|value| uuid::Uuid::parse_str(value).ok()) == Some(actor);
        match previous.get(id) {
            Some((old, previous_text, was_structural)) => {
                let mut original = previous_text.chars();
                // Older versions omitted the optional previous-format snapshot.
                let same = *old == attributes || (old["before"].is_null() && attributes["before"].is_null()
                    && ["actor","kind","time","id","source"].into_iter().all(|key| old[key]==attributes[key]));
                same && structural == *was_structural && (owned || text.chars().all(|character| original.any(|prior| prior == character)))
            },
            None => owned && (before.is_none() || attributes["source"].is_null()),
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn accepts(change: &str) -> bool {
        let source = format!(r#"{{"type":"doc","content":[{{"type":"paragraph","attrs":{{"formatChange":{change}}}}}]}}"#);
        document(&Tree::parse(source.as_bytes()).unwrap())
    }

    /// The editor has the same rules in src/model/stored.ts, and its tests read the same file.
    #[test]
    fn examples_shared_with_the_editor() {
        let examples: Vec<serde_json::Value> = serde_json::from_str(include_str!("stored-values.json")).unwrap();
        assert!(!examples.is_empty());
        for mut example in examples {
            if let Some(count) = example["repeat"].as_u64() {
                example["value"] = (example["value"].as_str().unwrap().to_owned() + &"é".repeat(count as usize)).into();
            }
            let value = example["value"].to_string();
            let stored = attribute(example["kind"].as_str().unwrap(), example["key"].as_str().unwrap(), &Tree::parse(value.as_bytes()).unwrap());
            assert_eq!(stored, example["stored"], "{example}");
        }
    }

    #[test]
    fn a_format_change_names_every_previous_property_and_no_other() {
        let change = |before: &str| format!(
            r#"{{"id":"s0123456789abcdef","actor":"bffffa2f-48e8-4113-9d7c-d0c24c34b64e","time":1,"kind":"formatting","before":{before}}}"#);
        let all = r#""style":"h1","align":null,"indent":0,"firstIndent":0,"rightIndent":0,"lineHeight":1.5,"spaceBefore":0,"spaceAfter":0"#;
        assert!(accepts(&change("null")));
        assert!(accepts(&change(&format!("{{{all}}}"))));
        assert!(accepts(&change(&format!(r#"{{{all},"list":{{"type":"ordered_list","listStyle":"decimal","order":3}},"text":{{"before":[],"after":[{{"type":"bold"}}]}}}}"#))));
        for wrong in [r#"{"style":"h1"}"#.into(), format!(r#"{{{all},"other":1}}"#), format!(r#"{{{all},"list":{{"type":"table"}}}}"#),
                      format!(r#"{{{all},"text":{{"before":[]}}}}"#), format!("{{{}}}", all.replace("h1", "h9"))] {
            assert!(!accepts(&change(&wrong)), "{wrong}");
        }
        assert!(!accepts(r#"{"kind":"formatting"}"#));
    }

    #[test]
    fn a_member_adds_only_changes_of_their_own() {
        let (actor, other) = (uuid::Uuid::from_u128(1), uuid::Uuid::from_u128(2));
        let source = format!(r#"{{"type":"doc","content":[{{"type":"paragraph","content":[{{"type":"text","text":"ab","marks":[{{"type":"reviewChange",
            "attrs":{{"id":"s0123456789abcdef","actor":"{actor}","time":1,"kind":"insertion","before":null,"source":null}}}}]}}]}}]}}"#);
        let reviewed = Tree::parse(source.as_bytes()).unwrap();
        assert!(document(&reviewed) && mentions_review(&source));
        assert!(review_transition(Some(&Tree::Null), &reviewed, actor));
        assert!(!review_transition(Some(&Tree::Null), &reviewed, other));
        assert!(review_transition(Some(&reviewed), &reviewed, other));
    }
}
