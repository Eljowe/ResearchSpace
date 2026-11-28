//! arXiv Atom lookup: `export.arxiv.org/api/query?id_list=<id>` to CSL-JSON.
//!
//! The response is Atom XML. The reader is a small string scanner for the
//! handful of elements this task needs rather than a general XML parser:
//! arXiv's entry shape is stable, the payload is a test fixture, and adding an
//! XML dependency for five fields would widen the build for no benefit. Text is
//! entity-decoded and tags are stripped before it reaches CSL.

use super::convert::{
    collapse_whitespace, date_parts_from_iso, parse_person_name, strip_doi_prefix, strip_markup,
    CslItem, CslName,
};
use super::MetadataError;

/// arXiv's public Atom query endpoint.
pub const ARXIV_QUERY_URL: &str = "https://export.arxiv.org/api/query";

/// The request URL for one arXiv id.
pub fn query_url(arxiv_id: &str) -> String {
    format!("{ARXIV_QUERY_URL}?id_list={arxiv_id}")
}

/// Parses an arXiv Atom feed into a preprint CSL item.
///
/// `issued` comes from `<published>` (the original submission), never from
/// `<updated>`; the latter is the last revision and would move papers to a
/// later year. `<updated>` is used only when a record lacks `<published>`.
pub fn parse_feed(body: &str, arxiv_id: &str) -> Result<CslItem, MetadataError> {
    let entry = extract_block(body, "entry")
        .ok_or_else(|| MetadataError::Upstream("arXiv response contains no entry".to_string()))?;

    let mut item = CslItem::new(arxiv_id, "article");
    item.title = element_text(entry, "title")
        .map(|title| strip_markup(&title))
        .filter(|title| !title.is_empty());
    item.container_title = Some("arXiv".to_string());
    item.issued = element_text(entry, "published")
        .and_then(|published| date_parts_from_iso(&published))
        .or_else(|| {
            element_text(entry, "updated").and_then(|updated| date_parts_from_iso(&updated))
        });
    item.doi = element_text(entry, "arxiv:doi")
        .map(|doi| strip_doi_prefix(&doi))
        .filter(|doi| !doi.is_empty());
    item.url = element_text(entry, "id").map(|url| url.trim().to_string());
    item.abstract_text = element_text(entry, "summary")
        .map(|summary| strip_markup(&summary))
        .filter(|summary| !summary.is_empty());

    let authors = authors_from_entry(entry);
    if !authors.is_empty() {
        item.author = Some(authors);
    }

    Ok(item)
}

fn authors_from_entry(entry: &str) -> Vec<CslName> {
    let mut authors = Vec::new();
    let mut rest = entry;
    while let Some(start) = rest.find("<author>") {
        let after_open = &rest[start + "<author>".len()..];
        let Some(end) = after_open.find("</author>") else {
            break;
        };
        let block = &after_open[..end];
        if let Some(name) = element_text(block, "name") {
            authors.push(parse_person_name(&strip_markup(&name)));
        }
        rest = &after_open[end + "</author>".len()..];
    }
    authors
}

/// Returns the contents of the first `<tag>...</tag>` pair.
///
/// arXiv tags carry no attributes in the elements read here, so an exact
/// opening-tag match is sufficient.
fn extract_block<'a>(xml: &'a str, tag: &str) -> Option<&'a str> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let start = xml.find(&open)? + open.len();
    let end = xml[start..].find(&close)? + start;
    Some(&xml[start..end])
}

fn element_text(xml: &str, tag: &str) -> Option<String> {
    extract_block(xml, tag).map(collapse_whitespace)
}

#[cfg(test)]
mod tests {
    use super::super::convert::CslDate;
    use super::*;
    use std::path::Path;

    fn fixture(name: &str) -> String {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../tests/fixtures/http")
            .join(name);
        std::fs::read_to_string(&path)
            .unwrap_or_else(|error| panic!("cannot read {}: {error}", path.display()))
    }

    #[test]
    fn parses_attention_as_a_preprint_using_the_published_date() {
        let item = parse_feed(&fixture("arxiv-1706.03762.xml"), "1706.03762")
            .expect("the recorded feed should parse");

        assert_eq!(item.id, "1706.03762");
        assert_eq!(item.item_type, "article");
        assert_eq!(item.title.as_deref(), Some("Attention Is All You Need"));
        assert_eq!(item.container_title.as_deref(), Some("arXiv"));
        assert_eq!(
            item.issued.as_ref().map(|date| date.date_parts[0].clone()),
            Some(vec![2017, 6, 12]),
            "issued must use published (2017), not updated (2023)"
        );
        assert_eq!(
            item.url.as_deref(),
            Some("http://arxiv.org/abs/1706.03762v7")
        );
        assert!(item.doi.is_none(), "this record has no arxiv:doi element");
        assert!(item
            .abstract_text
            .as_deref()
            .is_some_and(|text| text.starts_with("The dominant sequence transduction models")));

        let authors = item.author.as_deref().expect("authors should be mapped");
        assert_eq!(authors.len(), 8);
        assert_eq!(authors[0].given.as_deref(), Some("Ashish"));
        assert_eq!(authors[0].family.as_deref(), Some("Vaswani"));
        assert_eq!(authors[7].family.as_deref(), Some("Polosukhin"));
    }

    #[test]
    fn parses_resnet_and_collapses_multiline_summary_whitespace() {
        let item = parse_feed(&fixture("arxiv-1512.03385.xml"), "1512.03385")
            .expect("the recorded feed should parse");

        assert_eq!(
            item.title.as_deref(),
            Some("Deep Residual Learning for Image Recognition")
        );
        assert_eq!(item.issued.as_ref().and_then(CslDate::year), Some(2015));
        let abstract_text = item.abstract_text.expect("the summary should be mapped");
        assert!(abstract_text.starts_with("Deeper neural networks are more difficult to train."));
        assert!(
            !abstract_text.contains('\n'),
            "summary whitespace should be collapsed"
        );
        assert!(abstract_text.contains("ILSVRC & COCO 2015"));
        assert_eq!(item.author.as_ref().map(Vec::len), Some(4));
    }

    #[test]
    fn keeps_an_arxiv_doi_when_the_entry_has_one() {
        let body = "<feed><entry>\
            <id>http://arxiv.org/abs/2401.00001v2</id>\
            <title>A DOI-bearing preprint</title>\
            <summary>  A summary.  </summary>\
            <published>2024-01-02T00:00:00Z</published>\
            <updated>2024-03-04T00:00:00Z</updated>\
            <arxiv:doi>https://doi.org/10.1000/EXAMPLE</arxiv:doi>\
            <author><name>Doe, Jane</name></author>\
            </entry></feed>";

        let item = parse_feed(body, "2401.00001").expect("the feed should parse");
        assert_eq!(item.doi.as_deref(), Some("10.1000/EXAMPLE"));
        assert_eq!(
            item.issued.as_ref().map(|date| date.date_parts[0].clone()),
            Some(vec![2024, 1, 2])
        );
        assert_eq!(item.abstract_text.as_deref(), Some("A summary."));
        assert_eq!(
            item.author
                .as_ref()
                .and_then(|authors| authors[0].given.clone()),
            Some("Jane".to_string())
        );
        assert_eq!(
            item.author
                .as_ref()
                .and_then(|authors| authors[0].family.clone()),
            Some("Doe".to_string())
        );
    }

    #[test]
    fn rejects_a_feed_without_an_entry() {
        let error = parse_feed("<feed></feed>", "1706.03762")
            .expect_err("a feed without an entry must be rejected");
        assert!(matches!(error, MetadataError::Upstream(_)));
    }
}
