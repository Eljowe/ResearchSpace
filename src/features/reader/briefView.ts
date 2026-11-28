/**
 * Presentation model for the brief@4 additions (overview, tags, result
 * quantities) and the kind filter. Pure and synchronous: the pane renders what
 * these helpers return, and every branch has a table-driven unit test.
 *
 * A brief@3 brief carries neither `overview` nor `tags`, so every helper here
 * returns empty output for the missing fields; the pane then renders exactly
 * what it rendered before v4.
 */

import {
  STUDY_TYPES,
  type Brief,
  type BriefSection,
  type Claim,
  type ClaimKind,
  type StudyType,
} from '../../lib/brief/schema';
import { describeTruncation, type TruncationDescription } from '../../lib/brief/truncation';
import { describeSkipped, type SkippedDescription } from '../../lib/brief/skipped';
import { PROVIDERS } from '../../services/llm/registry';
import { briefSectionLabel } from './briefPaneModel';

/** `all` is the unfiltered kind filter; the rest are claim kinds. */
export type BriefFilterKind = ClaimKind | 'all';

export type BriefKindCounts = Record<BriefFilterKind, number>;

/** The kind filter's control order: All first, then the four kinds. */
export const BRIEF_KIND_FILTERS: readonly { id: BriefFilterKind; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'result', label: 'Results' },
  { id: 'method', label: 'Methods' },
  { id: 'claim', label: 'Claims' },
  { id: 'limitation', label: 'Limitations' },
];

export interface OverviewField {
  key: 'contribution' | 'researchQuestion' | 'studyType' | 'dataAndSetting';
  label: string;
  /** Human-facing text; a study type is already a label, never the raw enum. */
  value: string;
}

export interface BriefTagChip {
  /** The stored tag, unchanged. */
  tag: string;
  /** Set when the tag is a study-type value, otherwise null (a title/abstract term). */
  studyType: StudyType | null;
  /** Chip text: the study type as a human label, or the stored term. */
  label: string;
}

export interface ClaimQuantities {
  /** Empty when the claim carries no metric. */
  metric: string;
  /** Empty when the claim carries no value. */
  value: string;
  /** Empty when the claim carries no comparison. */
  comparison: string;
}

const STUDY_TYPE_LABELS: Record<StudyType, string> = {
  empirical: 'Empirical study',
  theoretical: 'Theoretical study',
  system: 'System or artifact',
  dataset: 'Dataset',
  benchmark: 'Benchmark',
  survey: 'Survey',
  'meta-analysis': 'Meta-analysis',
  replication: 'Replication',
  'negative-result': 'Negative result',
  position: 'Position paper',
  other: 'Other',
};

/** Human label for one closed-taxonomy study type (`empirical` -> `Empirical study`). */
export function studyTypeLabel(studyType: StudyType): string {
  return STUDY_TYPE_LABELS[studyType];
}

/**
 * Claim counts across every section, including `all`. A brief with no claims
 * yields all zeros, and `all` always equals the sum of the four kinds.
 */
export function kindCounts(brief: Pick<Brief, 'sections'>): BriefKindCounts {
  const counts: BriefKindCounts = { all: 0, result: 0, method: 0, claim: 0, limitation: 0 };
  for (const section of brief.sections) {
    for (const claim of section.claims) {
      counts.all += 1;
      counts[claim.kind] += 1;
    }
  }
  return counts;
}

/**
 * The sections the pane should render for one kind filter. `all` keeps every
 * section and every claim, so a section summary is never lost. A specific kind
 * narrows claim rows and drops a section that has no claim of that kind, so its
 * summary is not stranded above an empty list.
 */
export function filterSections(
  brief: Pick<Brief, 'sections'>,
  kind: BriefFilterKind,
): BriefSection[] {
  if (kind === 'all') return [...brief.sections];

  const sections: BriefSection[] = [];
  for (const section of brief.sections) {
    const claims = section.claims.filter((claim) => claim.kind === kind);
    if (claims.length > 0) sections.push({ ...section, claims });
  }
  return sections;
}

/** The empty-result copy for a filter that matched nothing. */
export function emptyFilterMessage(kind: BriefFilterKind): string {
  if (kind === 'all') return 'No claims in this brief.';
  const label = BRIEF_KIND_FILTERS.find((entry) => entry.id === kind)?.label ?? kind;
  return `No ${label.toLowerCase()} in this brief.`;
}

/**
 * The at-a-glance rows in display order: contribution, research question,
 * study type, then data and setting. Null, undefined, blank and unparseable
 * values are omitted, so an overview with only a contribution yields one row.
 */
export function overviewFields(brief: Pick<Brief, 'overview'>): OverviewField[] {
  const overview = brief.overview;
  if (overview === undefined) return [];

  const fields: OverviewField[] = [];
  const contribution = overview.contribution.trim();
  if (contribution.length > 0) {
    fields.push({ key: 'contribution', label: 'Contribution', value: contribution });
  }

  const researchQuestion = overview.researchQuestion?.trim() ?? '';
  if (researchQuestion.length > 0) {
    fields.push({
      key: 'researchQuestion',
      label: 'Research question',
      value: researchQuestion,
    });
  }

  if (overview.studyType !== undefined) {
    fields.push({
      key: 'studyType',
      label: 'Study type',
      value: studyTypeLabel(overview.studyType),
    });
  }

  const dataAndSetting = overview.dataAndSetting?.trim() ?? '';
  if (dataAndSetting.length > 0) {
    fields.push({ key: 'dataAndSetting', label: 'Data and setting', value: dataAndSetting });
  }

  return fields;
}

function asStudyType(tag: string): StudyType | null {
  return (STUDY_TYPES as readonly string[]).includes(tag) ? (tag as StudyType) : null;
}

/**
 * Tag chips in stored order. A study-type value is labelled as a study type
 * (`empirical` -> `Empirical study`); anything else is a term copied from the
 * title or abstract and keeps its own text. Blank tags are skipped and
 * case-insensitive duplicates collapse to the first occurrence.
 */
export function tagChips(tags: readonly string[] | undefined): BriefTagChip[] {
  if (tags === undefined) return [];

  const chips: BriefTagChip[] = [];
  const seen = new Set<string>();
  for (const raw of tags) {
    const tag = raw.trim();
    if (tag.length === 0) continue;

    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    const studyType = asStudyType(tag);
    chips.push({
      tag,
      studyType,
      label: studyType === null ? tag : studyTypeLabel(studyType),
    });
  }
  return chips;
}

/**
 * The optional quantity chips a result claim may carry. Values are trimmed and
 * an absent or blank field becomes the empty string, so the row can test each
 * one without repeating the schema's optional handling.
 */
export function claimQuantities(
  claim: Pick<Claim, 'metric' | 'value' | 'comparison'>,
): ClaimQuantities {
  return {
    metric: claim.metric?.trim() ?? '',
    value: claim.value?.trim() ?? '',
    comparison: claim.comparison?.trim() ?? '',
  };
}

/**
 * True only when the brief stored a paper-details fingerprint that differs from
 * the paper's current one. A brief stored before the field existed (or written
 * without library metadata) carries none and shows no notice, and a missing
 * current fingerprint (no library row, or the lookup has not answered) compares
 * as nothing to say.
 */
export function briefPaperDetailsChanged(
  brief: Pick<Brief, 'paperFingerprint'>,
  current: string | null | undefined,
): boolean {
  const stored = brief.paperFingerprint;
  if (stored === undefined || stored.length === 0) return false;
  if (current === null || current === undefined || current.length === 0) return false;
  return stored !== current;
}

/**
 * The truncation notice for a brief: nothing cut yields `count: 0` and an
 * empty line, so the pane renders it only when something was cut. Labels use
 * the same detected-heading fallback as the section headings, so the notice
 * never shows an internal `s1` id.
 */
export function briefTruncationNotice(
  brief: Pick<Brief, 'sections' | 'truncation'>,
  titles?: Readonly<Record<string, string>>,
): TruncationDescription {
  const labels: Record<string, string> = {};
  brief.truncation.forEach((entry, position) => {
    const index = brief.sections.findIndex((section) => section.sectionId === entry.sectionId);
    labels[entry.sectionId] = briefSectionLabel(
      entry.sectionId,
      titles,
      index === -1 ? position : index,
    );
  });
  return describeTruncation(brief.truncation, labels);
}

/**
 * The skipped-section notice for a brief: nothing dropped yields `count: 0` and
 * an empty line. A dropped section is absent from `sections`, so its label falls
 * back to the skipped entry's own position, keeping the heading fallback the
 * same as the truncation notice.
 */
export function briefSkippedNotice(
  brief: Pick<Brief, 'sections' | 'skipped'>,
  titles?: Readonly<Record<string, string>>,
): SkippedDescription {
  const skipped = brief.skipped ?? [];
  const labels: Record<string, string> = {};
  skipped.forEach((entry, position) => {
    const index = brief.sections.findIndex((section) => section.sectionId === entry.sectionId);
    labels[entry.sectionId] = briefSectionLabel(
      entry.sectionId,
      titles,
      index === -1 ? position : index,
    );
  });
  return describeSkipped(skipped, labels);
}

/**
 * The per-section offer shown after a limitation notice. Every promptable
 * section is either kept or skipped, and a synthesis call closes the run, so the
 * cost is `sections + skipped + 1`. A brief with no sections still spends the
 * synthesis call, so the count never drops below two.
 */
export function perSectionActionLabel(brief: Pick<Brief, 'sections' | 'skipped'>): {
  calls: number;
  label: string;
} {
  const calls = Math.max(2, brief.sections.length + (brief.skipped?.length ?? 0) + 1);
  return { calls, label: `Brief section by section (${calls} calls)` };
}

/**
 * The mock provider's model ids, read from the registry rather than repeated
 * here: the stored record's model is `input.model ?? provider.model ??
 * provider.id`, and the registry lists both the provider id and its model.
 */
const MOCK_MODEL_IDS: readonly string[] = PROVIDERS.filter((provider) => provider.id === 'mock')
  .flatMap((provider) => [provider.id, provider.defaultModel])
  .map((id) => id.trim().toLowerCase())
  .filter((id) => id.length > 0);

/**
 * True only for the deterministic offline provider. A hosted or local
 * (Ollama) brief keeps its own provenance line and no mock explanation.
 */
export function isMockBrief(model: string): boolean {
  const token = model.trim().toLowerCase();
  return token.length > 0 && MOCK_MODEL_IDS.includes(token);
}
