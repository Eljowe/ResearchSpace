import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowLeftIcon, CheckIcon, QuoteIcon } from '../../components/Icons';
import type { Claim } from '../../services/llm/provider';
import type { ResolvedQuote } from '../../lib/anchor/resolve';
import { resolveQuote } from '../../lib/anchor/resolve';
import { repository } from '../../db/memory';
import { sampleArticle, sampleArticleText } from '../../db/seed';
import { buildMockBrief } from '../../services/llm/mock';
import { normalize } from '../../lib/text/normalize';
import { truncateWords } from '../../lib/text/sentences';

interface Entry {
  claim: Claim;
  number: number;
  resolved: ResolvedQuote | null;
}

interface SectionView {
  sectionId: string;
  summary: string;
  entries: Entry[];
}

interface SentenceRange {
  start: number;
  end: number;
}

const SENTENCE_RANGES = buildSentenceRanges();

function buildSentenceRanges(): Map<string, SentenceRange> {
  const doc = normalize(sampleArticleText).norm;
  const ranges = new Map<string, SentenceRange>();
  let cursor = 0;

  for (const paragraph of sampleArticle.paragraphs) {
    paragraph.sentences.forEach((sentence, index) => {
      const needle = normalize(sentence).norm;
      const at = doc.indexOf(needle, cursor);
      const start = at === -1 ? cursor : at;
      const end = start + needle.length;
      cursor = end;
      ranges.set(`${paragraph.id}:${index}`, { start, end });
    });
  }
  return ranges;
}

export default function Reader() {
  const sections = useMemo<SectionView[]>(() => {
    const brief = buildMockBrief({
      sourceId: sampleArticle.sourceId,
      title: sampleArticle.title,
      text: sampleArticleText,
    });

    let number = 0;
    return brief.sections.map((section) => ({
      sectionId: section.sectionId,
      summary: section.summary,
      entries: section.claims.map((claim) => {
        number += 1;
        const quote = claim.quotes[0];
        return {
          claim,
          number,
          resolved: resolveQuote(sampleArticleText, quote?.text ?? claim.text),
        };
      }),
    }));
  }, []);

  const entries = useMemo(() => sections.flatMap((section) => section.entries), [sections]);
  const [activeId, setActiveId] = useState<string | null>(() => entries[0]?.claim.id ?? null);
  const activeEntry = entries.find((entry) => entry.claim.id === activeId) ?? null;
  const annotations = useMemo(() => repository.listAnnotations(sampleArticle.sourceId), []);
  const grounded = entries.filter((entry) => entry.resolved !== null).length;

  useEffect(() => {
    const target = document.querySelector<HTMLElement>('[data-claim-highlight="true"]');
    target?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [activeId]);

  const activeResolved = activeEntry?.resolved ?? null;
  const activeQuote = activeEntry?.claim.quotes[0];

  const activeLocation = useMemo(() => {
    if (activeResolved === null) return null;
    let paragraphNumber = 0;
    for (const paragraph of sampleArticle.paragraphs) {
      paragraphNumber += 1;
      for (let index = 0; index < paragraph.sentences.length; index += 1) {
        const range = SENTENCE_RANGES.get(`${paragraph.id}:${index}`);
        if (
          range !== undefined &&
          activeResolved.start < range.end &&
          activeResolved.end > range.start
        ) {
          return { paragraph: paragraphNumber, section: paragraph.id };
        }
      }
    }
    return null;
  }, [activeResolved]);

  return (
    <div className="reader">
      <div className="reader__toolbar">
        <Link className="btn btn--ghost btn--sm" to="/">
          <ArrowLeftIcon size={14} />
          Library
        </Link>
        <span className="toolbar__sep" aria-hidden="true" />
        <span className="truncate" style={{ maxWidth: 360 }} title={sampleArticle.title}>
          {sampleArticle.title}
        </span>
        <span className="toolbar__sep" aria-hidden="true" />
        <div className="toolbar-group" aria-label="Page navigation">
          <button type="button" className="btn btn--ghost btn--sm" disabled title="Previous page">
            ‹
          </button>
          <span className="mono" style={{ fontSize: 11 }}>
            Page 1 / 1
          </span>
          <button type="button" className="btn btn--ghost btn--sm" disabled title="Next page">
            ›
          </button>
        </div>
        <span className="toolbar__sep" aria-hidden="true" />
        <span className="mono" style={{ fontSize: 10.5 }}>
          100%
        </span>
        <span className="toolbar__spacer" />
        <span className="mono" style={{ fontSize: 10, color: 'var(--muted-2)' }}>
          Stub document · no PDF loaded
        </span>
      </div>

      <div className="reader__body">
        <section className="brief" aria-label="Brief">
          <div className="brief__head">
            <div className="brief__head-row">
              <span className="eyebrow">Brief</span>
              <span className="brief__count">
                {entries.length} claims · {grounded} grounded
              </span>
            </div>
            <p className="tldr">
              Mock brief. Every claim carries a verbatim quote from the document, so it can be
              anchored and highlighted without a model.
            </p>
          </div>

          <div className="brief__scroll">
            {sections.map((section) => (
              <div className="brief-section" key={section.sectionId}>
                <h2 className="brief-section__title">{section.sectionId}</h2>
                <p className="brief-section__summary">{section.summary}</p>
                {section.entries.map((entry) => {
                  const isActive = entry.claim.id === activeId;
                  return (
                    <button
                      key={entry.claim.id}
                      type="button"
                      className={isActive ? 'claim claim--active' : 'claim'}
                      aria-pressed={isActive}
                      onClick={() => setActiveId(entry.claim.id)}
                    >
                      <span className="claim__marker">[{entry.number}]</span>
                      <span className="claim__body">
                        <span className="claim__text">{entry.claim.text}</span>
                        <span className="claim__meta">
                          <span className={`kind kind--${entry.claim.kind}`}>
                            {entry.claim.kind}
                          </span>
                          {entry.resolved !== null ? (
                            <span className="grounded">
                              <CheckIcon size={10} /> grounded
                            </span>
                          ) : (
                            <span className="grounded grounded--none">unanchored</span>
                          )}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>
            ))}
          </div>
        </section>

        <section className="doc" aria-label="Document">
          <article className="doc__page">
            <p className="doc__kicker">Stub page · mock extraction</p>
            <h1 className="doc__title">{sampleArticle.title}</h1>
            <p className="doc__byline">{sampleArticle.authors.join(' · ')}</p>
            <p className="doc__venue">
              {sampleArticle.venue} · {sampleArticle.year}
            </p>
            <div className="doc__rule" />

            {sampleArticle.paragraphs.map((paragraph) => (
              <p className="doc__p" key={paragraph.id}>
                {paragraph.sentences.map((sentence, index) => {
                  const range = SENTENCE_RANGES.get(`${paragraph.id}:${index}`);
                  const isActive =
                    activeResolved !== null &&
                    range !== undefined &&
                    activeResolved.start < range.end &&
                    activeResolved.end > range.start;
                  return (
                    <span
                      key={`${paragraph.id}-${index}`}
                      className={isActive ? 'doc__sentence doc__sentence--active' : 'doc__sentence'}
                      data-claim-highlight={isActive ? 'true' : undefined}
                      title={isActive ? 'Highlighted by the active claim' : undefined}
                    >
                      {sentence}
                      {index < paragraph.sentences.length - 1 ? ' ' : ''}
                    </span>
                  );
                })}
              </p>
            ))}

            <div className="doc__pagefoot">1</div>
          </article>
        </section>

        <aside className="grounding" aria-label="Grounding">
          <div className="grounding__head">
            <div className="brief__head-row">
              <span className="eyebrow">Grounding</span>
              <span className="brief__count mono">
                {grounded}/{entries.length}
              </span>
            </div>
            <p className="grounding__hint">
              Select a claim to highlight the sentence it was extracted from.
            </p>
          </div>

          <div className="grounding__scroll">
            {activeEntry === null ? (
              <div className="empty">
                <QuoteIcon size={20} />
                No claim selected.
              </div>
            ) : (
              <>
                <div className="grounding__label">
                  Claim [{activeEntry.number}] · {activeEntry.claim.kind}
                </div>
                {activeResolved === null ? (
                  <p className="grounding__hint">
                    This claim’s quote could not be located in the document text.
                  </p>
                ) : (
                  <>
                    <blockquote className="grounding__quote">
                      {activeQuote?.text ?? activeEntry.claim.text}
                    </blockquote>
                    <div className="grounding__meta">
                      <span className={`meta-pill meta-pill--${activeResolved.method}`}>
                        {activeResolved.method}
                      </span>
                      <span className="meta-pill">
                        {Math.round(activeResolved.confidence * 100)}% confident
                      </span>
                      <span className="meta-pill">p. {activeQuote?.page ?? 1}</span>
                    </div>
                    <p className="grounding__hint" style={{ marginTop: 10 }}>
                      {activeLocation === null
                        ? 'Resolved in normalized text.'
                        : `Highlighted in paragraph ${activeLocation.paragraph} of the stub page.`}{' '}
                      <span className="mono" style={{ fontSize: 10, color: 'var(--muted-2)' }}>
                        chars {activeResolved.start}–{activeResolved.end}
                      </span>
                    </p>
                    <p className="grounding__hint" style={{ marginTop: 8, fontSize: 11 }}>
                      The highlight is produced by resolving the quote against the document, not by
                      a hard-coded mapping.
                    </p>
                  </>
                )}
              </>
            )}

            <div className="grounding__section">
              <div className="grounding__label">Annotations ({annotations.length})</div>
              {annotations.map((annotation) => (
                <div className="annotation" key={annotation.id}>
                  <p className="annotation__quote">
                    “{truncateWords(annotation.anchor.quote, 18)}”
                  </p>
                  <p className="annotation__comment">{annotation.comment}</p>
                  <p className="annotation__meta">
                    p. {annotation.anchor.page} · {annotation.anchor.method} ·{' '}
                    {Math.round(annotation.anchor.confidence * 100)}%
                  </p>
                </div>
              ))}
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}
