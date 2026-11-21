//! The CSL-JSON shapes and mapping helpers shared by the metadata sources.
//!
//! Both Crossref and arXiv go through one mapping layer so a field is spelled
//! the same way regardless of where it came from. The subset here matches
//! `docs/EXPORT.md` section 1; fields a source does not supply are omitted
//! rather than written as `null`.

use serde::Serialize;
use serde_json::Value;

/// A structured CSL name. Exactly one of `family`/`given` or `literal` is set.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CslName {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub family: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub given: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub suffix: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub literal: Option<String>,
}

impl CslName {
    /// A name that cannot be split into family/given, such as an organisation.
    pub fn literal(name: impl Into<String>) -> Self {
        Self {
            family: None,
            given: None,
            suffix: None,
            literal: Some(name.into()),
        }
    }
}

/// A CSL date, e.g. `{"date-parts": [[2017, 6, 12]]}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CslDate {
    #[serde(rename = "date-parts")]
    pub date_parts: Vec<Vec<i32>>,
}

impl CslDate {
    /// First year in the date, when one was parsed.
    pub fn year(&self) -> Option<i32> {
        self.date_parts
            .first()
            .and_then(|parts| parts.first().copied())
    }
}

/// The CSL-JSON record returned by a metadata lookup.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct CslItem {
    pub id: String,
    #[serde(rename = "type")]
    pub item_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub author: Option<Vec<CslName>>,
    #[serde(rename = "container-title", skip_serializing_if = "Option::is_none")]
    pub container_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub issued: Option<CslDate>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub volume: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub issue: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub publisher: Option<String>,
    #[serde(rename = "DOI", skip_serializing_if = "Option::is_none")]
    pub doi: Option<String>,
    #[serde(rename = "URL", skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(rename = "abstract", skip_serializing_if = "Option::is_none")]
    pub abstract_text: Option<String>,
}

impl CslItem {
    pub fn new(id: impl Into<String>, item_type: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            item_type: item_type.into(),
            ..Self::default()
        }
    }
}

/// Parses `2017-06-12T17:57:34Z`, `2017-06-12`, `2017-06` or `2017`.
///
/// Returns `None` for anything that is not a plausible ISO-8601 date prefix;
/// metadata sources are rejected rather than guessed at.
pub fn date_parts_from_iso(value: &str) -> Option<CslDate> {
    let date = value.trim().split(['T', ' ']).next()?;
    let mut parts = Vec::new();
    for segment in date.split('-') {
        if segment.is_empty() {
            return None;
        }
        let number: i32 = segment.parse().ok()?;
        if number < 1 {
            return None;
        }
        parts.push(number);
    }

    let month_ok = parts.get(1).is_none_or(|month| (1..=12).contains(month));
    let day_ok = parts.get(2).is_none_or(|day| (1..=31).contains(day));
    if parts.is_empty() || parts.len() > 3 || !month_ok || !day_ok {
        return None;
    }

    Some(CslDate {
        date_parts: vec![parts],
    })
}

/// Splits an author name into CSL family/given parts.
///
/// This is the heuristic used for arXiv's `<name>` strings: a comma means
/// "family, given", otherwise the last whitespace-separated token is the
/// family name. A single token becomes a `literal` name because a family name
/// alone is not safe to rewrite into "Given Family" on export.
pub fn parse_person_name(raw: &str) -> CslName {
    let name = collapse_whitespace(raw);
    if name.is_empty() {
        return CslName::literal("");
    }

    if let Some((family, given)) = name.split_once(',') {
        let family = family.trim();
        let given = given.trim();
        if family.is_empty() {
            return CslName::literal(name);
        }
        return CslName {
            family: Some(family.to_string()),
            given: non_empty(given.to_string()),
            suffix: None,
            literal: None,
        };
    }

    let mut tokens: Vec<&str> = name.split_whitespace().collect();
    if tokens.len() < 2 {
        return CslName::literal(name);
    }
    let family = tokens.pop().unwrap_or_default().to_string();
    CslName {
        family: Some(family),
        given: non_empty(tokens.join(" ")),
        suffix: None,
        literal: None,
    }
}

/// Decodes the XML entities that occur in Atom and Crossref payloads.
///
/// Unknown entities are left untouched; the parser is conservative because it
/// feeds bibliographic fields, not HTML.
pub fn decode_xml_entities(input: &str) -> String {
    let mut decoded = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(index) = rest.find('&') {
        decoded.push_str(&rest[..index]);
        let tail = &rest[index..];
        match tail.find(';') {
            Some(end) => {
                let entity = &tail[1..end];
                match decode_one_entity(entity) {
                    Some(character) => {
                        decoded.push(character);
                    }
                    None => decoded.push_str(&tail[..=end]),
                }
                rest = &tail[end + 1..];
            }
            None => {
                decoded.push_str(tail);
                rest = "";
            }
        }
    }
    decoded.push_str(rest);
    decoded
}

fn decode_one_entity(entity: &str) -> Option<char> {
    match entity {
        "amp" => Some('&'),
        "lt" => Some('<'),
        "gt" => Some('>'),
        "quot" => Some('"'),
        "apos" => Some('\''),
        _ => {
            let number = entity.strip_prefix('#')?;
            let hexadecimal = number
                .strip_prefix('x')
                .or_else(|| number.strip_prefix('X'));
            let code = match hexadecimal {
                Some(digits) => u32::from_str_radix(digits, 16).ok()?,
                None => number.parse().ok()?,
            };
            char::from_u32(code)
        }
    }
}

/// Removes XML/HTML tags, decodes entities, and collapses whitespace.
///
/// Crossref abstracts arrive as JATS fragments and arXiv summaries contain
/// line breaks, so both are normalised before they enter CSL.
pub fn strip_markup(input: &str) -> String {
    let mut text = String::with_capacity(input.len());
    let mut in_tag = false;
    for character in input.chars() {
        match character {
            '<' => in_tag = true,
            '>' => {
                in_tag = false;
                text.push(' ');
            }
            _ if !in_tag => text.push(character),
            _ => {}
        }
    }
    collapse_whitespace(&decode_xml_entities(&text))
}

/// Collapses every whitespace run to one space and trims the ends.
pub fn collapse_whitespace(input: &str) -> String {
    input.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Reads a Crossref field that may be a string, a number, or an array of
/// strings (many Crossref fields are arrays, including `title`).
pub fn text_value(value: Option<&Value>) -> Option<String> {
    match value? {
        Value::String(text) => non_empty(collapse_whitespace(text)),
        Value::Array(values) => values.iter().find_map(|value| text_value(Some(value))),
        Value::Number(number) => Some(number.to_string()),
        _ => None,
    }
}

/// Removes a DOI URL or `doi:` prefix, keeping the case of the DOI itself.
pub fn strip_doi_prefix(raw: &str) -> String {
    let mut doi = raw.trim();
    const PREFIXES: [&str; 5] = [
        "https://doi.org/",
        "http://doi.org/",
        "https://dx.doi.org/",
        "http://dx.doi.org/",
        "doi:",
    ];
    for prefix in PREFIXES {
        if doi
            .get(..prefix.len())
            .is_some_and(|head| head.eq_ignore_ascii_case(prefix))
        {
            doi = doi[prefix.len()..].trim();
            break;
        }
    }
    doi.to_string()
}

/// Normalises a user-entered DOI: strips the resolver prefix and lowercases it.
pub fn normalize_doi(raw: &str) -> String {
    strip_doi_prefix(raw).to_ascii_lowercase()
}

fn non_empty(value: String) -> Option<String> {
    if value.is_empty() {
        None
    } else {
        Some(value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_iso_dates_into_csl_date_parts() {
        let cases = [
            ("2017-06-12T17:57:34Z", Some(vec![2017, 6, 12])),
            ("2015-12-10", Some(vec![2015, 12, 10])),
            ("2015-12", Some(vec![2015, 12])),
            ("2015", Some(vec![2015])),
            ("2026-13-01", None),
            ("2026-02-32", None),
            ("not a date", None),
            ("", None),
        ];

        for (input, expected) in cases {
            let parsed = date_parts_from_iso(input);
            assert_eq!(
                parsed.map(|date| date.date_parts[0].clone()),
                expected,
                "date input {input:?}"
            );
        }
    }

    #[test]
    fn parses_person_names_with_family_and_given_parts() {
        let cases = [
            (
                "Ashish Vaswani",
                CslName {
                    family: Some("Vaswani".into()),
                    given: Some("Ashish".into()),
                    suffix: None,
                    literal: None,
                },
            ),
            (
                "Vaswani, Ashish",
                CslName {
                    family: Some("Vaswani".into()),
                    given: Some("Ashish".into()),
                    suffix: None,
                    literal: None,
                },
            ),
            (
                "Aidan N. Gomez",
                CslName {
                    family: Some("Gomez".into()),
                    given: Some("Aidan N.".into()),
                    suffix: None,
                    literal: None,
                },
            ),
            ("Plato", CslName::literal("Plato")),
        ];

        for (input, expected) in cases {
            assert_eq!(parse_person_name(input), expected, "name input {input:?}");
        }
    }

    #[test]
    fn decodes_named_and_numeric_xml_entities() {
        let cases = [
            ("Attention &amp; memory", "Attention & memory"),
            ("&lt;tag&gt;", "<tag>"),
            ("&#65;&#x42;", "AB"),
            ("no entities", "no entities"),
            ("unknown &nbsp; stays", "unknown &nbsp; stays"),
        ];

        for (input, expected) in cases {
            assert_eq!(decode_xml_entities(input), expected, "input {input:?}");
        }
    }

    #[test]
    fn strips_markup_and_collapses_whitespace() {
        assert_eq!(
            strip_markup("<jats:p>First  line.</jats:p>\n<jats:p>Second &amp; last.</jats:p>"),
            "First line. Second & last."
        );
        assert_eq!(collapse_whitespace("  a \n b\t c  "), "a b c");
    }

    #[test]
    fn reads_string_number_and_array_values() {
        assert_eq!(
            text_value(Some(&json!("Deep learning"))),
            Some("Deep learning".into())
        );
        assert_eq!(text_value(Some(&json!(521))), Some("521".into()));
        assert_eq!(
            text_value(Some(&json!(["PLoS ONE", "Ignored"]))),
            Some("PLoS ONE".into())
        );
        assert_eq!(text_value(Some(&json!([]))), None);
        assert_eq!(text_value(None), None);
    }

    #[test]
    fn normalises_doi_prefixes_and_case() {
        let cases = [
            ("10.1038/NATURE14539", "10.1038/nature14539"),
            ("https://doi.org/10.1038/NATURE14539", "10.1038/nature14539"),
            (
                "http://dx.doi.org/10.1371/journal.pone.0026780",
                "10.1371/journal.pone.0026780",
            ),
            ("doi:10.1038/NATURE14539", "10.1038/nature14539"),
        ];

        for (input, expected) in cases {
            assert_eq!(normalize_doi(input), expected, "doi input {input:?}");
        }
    }
}
