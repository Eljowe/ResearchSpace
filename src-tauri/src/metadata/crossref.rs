//! Crossref work lookup: `https://api.crossref.org/works/<doi>` to CSL-JSON.
//!
//! Crossref returns the record under `message`; only the fields used by the
//! library are mapped, and every other Crossref field is intentionally left
//! out until a feature needs it (see `docs/EXPORT.md` section 3).

use serde_json::Value;

use super::convert::{strip_markup, text_value, CslDate, CslItem, CslName};
use super::MetadataError;

/// Crossref's public work endpoint.
pub const CROSSREF_WORK_URL: &str = "https://api.crossref.org/works/";

/// The request URL for one DOI. The DOI has already been normalised.
pub fn work_url(doi: &str) -> String {
    format!("{CROSSREF_WORK_URL}{doi}")
}

/// Maps a Crossref work type to the CSL type used by the library.
///
/// The v1 mapping is deliberately small: unknown Crossref types become
/// `article-journal`, matching the import default in `docs/DATA-MODEL.md`
/// section 5.
pub fn map_type(crossref_type: &str) -> &'static str {
    match crossref_type {
        "journal-article" => "article-journal",
        "proceedings-article" => "paper-conference",
        "book-chapter" => "chapter",
        "report" => "report",
        _ => "article-journal",
    }
}

/// Parses a Crossref work response body into a CSL item.
///
/// `requested_doi` fills `DOI` when the record omits it (Crossref normally
/// repeats it) and is the CSL `id`.
pub fn parse_work(body: &str, requested_doi: &str) -> Result<CslItem, MetadataError> {
    let response: Value = serde_json::from_str(body).map_err(|error| {
        MetadataError::Upstream(format!("Crossref returned invalid JSON: {error}"))
    })?;
    let message = response
        .get("message")
        .and_then(Value::as_object)
        .ok_or_else(|| {
            MetadataError::Upstream("Crossref response is missing the message object".to_string())
        })?;

    let doi = text_value(message.get("DOI")).unwrap_or_else(|| requested_doi.to_string());
    let crossref_type = message
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("journal-article");
    let mut item = CslItem::new(doi.clone(), map_type(crossref_type));

    item.title = message
        .get("title")
        .and_then(|value| text_value(Some(value)))
        .map(|title| strip_markup(&title))
        .filter(|title| !title.is_empty());

    let authors: Vec<CslName> = message
        .get("author")
        .and_then(Value::as_array)
        .map(|authors| authors.iter().filter_map(name_from_crossref).collect())
        .unwrap_or_default();
    if !authors.is_empty() {
        item.author = Some(authors);
    }

    item.container_title = message
        .get("container-title")
        .and_then(|value| text_value(Some(value)))
        .map(|title| strip_markup(&title))
        .filter(|title| !title.is_empty());
    item.issued = date_from_crossref(message.get("issued"));
    item.page = text_value(message.get("page"));
    item.volume = text_value(message.get("volume"));
    item.issue = text_value(message.get("issue"));
    item.publisher = text_value(message.get("publisher"));
    item.doi = Some(doi);
    item.url = text_value(message.get("URL"));
    item.abstract_text = message
        .get("abstract")
        .and_then(Value::as_str)
        .map(strip_markup)
        .filter(|abstract_text| !abstract_text.is_empty());

    Ok(item)
}

fn name_from_crossref(value: &Value) -> Option<CslName> {
    let family = text_value(value.get("family"));
    let given = text_value(value.get("given"));
    let suffix = text_value(value.get("suffix"));
    let literal = text_value(value.get("name"));
    if family.is_none() && literal.is_none() {
        return None;
    }
    Some(CslName {
        family,
        given,
        suffix,
        literal,
    })
}

fn date_from_crossref(value: Option<&Value>) -> Option<CslDate> {
    let first = value?.get("date-parts")?.as_array()?.first()?.as_array()?;
    let parts: Vec<i32> = first
        .iter()
        .filter_map(Value::as_i64)
        .filter_map(|part| i32::try_from(part).ok())
        .take(3)
        .collect();
    if parts.is_empty() {
        None
    } else {
        Some(CslDate {
            date_parts: vec![parts],
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::path::Path;

    fn fixture(name: &str) -> String {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../tests/fixtures/http")
            .join(name);
        std::fs::read_to_string(&path)
            .unwrap_or_else(|error| panic!("cannot read {}: {error}", path.display()))
    }

    #[test]
    fn maps_crossref_work_types_to_csl() {
        let cases = [
            ("journal-article", "article-journal"),
            ("proceedings-article", "paper-conference"),
            ("book-chapter", "chapter"),
            ("report", "report"),
            ("posted-content", "article-journal"),
        ];

        for (crossref_type, expected) in cases {
            assert_eq!(map_type(crossref_type), expected, "type {crossref_type}");
        }
    }

    #[test]
    fn parses_a_plos_journal_article_from_the_recorded_fixture() {
        let item = parse_work(
            &fixture("crossref-10.1371-journal.pone.0026780.json"),
            "10.1371/journal.pone.0026780",
        )
        .expect("the recorded record should parse");

        assert_eq!(item.id, "10.1371/journal.pone.0026780");
        assert_eq!(item.item_type, "article-journal");
        assert_eq!(
            item.title.as_deref(),
            Some("Identification of Human NK17/NK1 Cells")
        );
        assert_eq!(item.container_title.as_deref(), Some("PLoS ONE"));
        assert_eq!(item.issued.as_ref().and_then(CslDate::year), Some(2011));
        assert_eq!(
            item.issued.as_ref().map(|date| date.date_parts[0].clone()),
            Some(vec![2011, 10, 21])
        );
        assert_eq!(item.page.as_deref(), Some("e26780"));
        assert_eq!(item.volume.as_deref(), Some("6"));
        assert_eq!(item.issue.as_deref(), Some("10"));
        assert_eq!(
            item.publisher.as_deref(),
            Some("Public Library of Science (PLoS)")
        );
        assert_eq!(item.doi.as_deref(), Some("10.1371/journal.pone.0026780"));
        assert_eq!(
            item.url.as_deref(),
            Some("https://doi.org/10.1371/journal.pone.0026780")
        );
        assert!(item.abstract_text.is_none(), "this record has no abstract");

        let authors = item.author.as_deref().expect("authors should be mapped");
        assert_eq!(authors.len(), 7);
        assert_eq!(authors[0].family.as_deref(), Some("Pandya"));
        assert_eq!(authors[0].given.as_deref(), Some("Abhilash D."));
        assert_eq!(authors[2].family.as_deref(), Some("Høglund"));
    }

    #[test]
    fn parses_the_ioannidis_plos_medicine_article() {
        let item = parse_work(
            &fixture("crossref-10.1371-journal.pmed.0020124.json"),
            "10.1371/journal.pmed.0020124",
        )
        .expect("the recorded record should parse");

        assert_eq!(item.item_type, "article-journal");
        assert!(
            item.title.as_deref().is_some_and(
                |title| title.contains("Why Most Published Research Findings Are False")
            ),
            "unexpected title: {:?}",
            item.title
        );
        let authors = item.author.as_deref().expect("authors should be mapped");
        assert_eq!(authors[0].family.as_deref(), Some("Ioannidis"));
        assert_eq!(item.issued.as_ref().and_then(CslDate::year), Some(2005));
    }

    #[test]
    fn parses_a_nature_journal_article_with_volume_and_pages() {
        let item = parse_work(
            &fixture("crossref-10.1038-nature14539.json"),
            "10.1038/nature14539",
        )
        .expect("the recorded record should parse");

        assert_eq!(item.item_type, "article-journal");
        assert_eq!(item.title.as_deref(), Some("Deep learning"));
        assert_eq!(item.container_title.as_deref(), Some("Nature"));
        assert_eq!(
            item.issued.as_ref().map(|date| date.date_parts[0].clone()),
            Some(vec![2015, 5, 27])
        );
        assert_eq!(item.page.as_deref(), Some("436-444"));
        assert_eq!(item.volume.as_deref(), Some("521"));
        assert_eq!(item.issue.as_deref(), Some("7553"));
        assert_eq!(item.doi.as_deref(), Some("10.1038/nature14539"));
        let authors = item.author.as_deref().expect("authors should be mapped");
        assert_eq!(authors[0].family.as_deref(), Some("LeCun"));
        assert_eq!(authors[0].given.as_deref(), Some("Yann"));
    }

    #[test]
    fn keeps_an_abstract_only_when_crossref_supplies_one() {
        let body = json!({
            "status": "ok",
            "message": {
                "DOI": "10.1000/example",
                "type": "journal-article",
                "title": ["A title"],
                "abstract": "<jats:p>First line.</jats:p><jats:p>Second &amp; last.</jats:p>"
            }
        })
        .to_string();

        let item = parse_work(&body, "10.1000/example").expect("the body should parse");
        assert_eq!(
            item.abstract_text.as_deref(),
            Some("First line. Second & last.")
        );
    }

    #[test]
    fn rejects_a_body_without_the_message_object() {
        let error = parse_work(r#"{"status":"ok"}"#, "10.1000/example")
            .expect_err("a missing message must be rejected");
        assert!(matches!(error, MetadataError::Upstream(_)));

        let malformed =
            parse_work("not json", "10.1000/example").expect_err("malformed JSON must be rejected");
        assert!(matches!(malformed, MetadataError::Upstream(_)));
    }
}
