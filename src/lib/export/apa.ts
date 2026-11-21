import { yearOf } from '../csl/citeKey';
import type { CslItem, CslName } from '../csl/types';

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

function initials(given: string | undefined): string {
  if (given === undefined || given.trim().length === 0) return '';
  return given
    .split(/\s+/)
    .map((part) => part.replace(/[^A-Za-z\u00C0-\u024F]/g, ''))
    .filter((part) => part.length > 0)
    .map((part) => `${part.charAt(0).toUpperCase()}.`)
    .join(' ');
}

function apaName(name: CslName): string {
  if (name.literal !== undefined) return name.literal;
  const family = name.family ?? '';
  const givenInitials = initials(name.given);
  const suffix = name.suffix === undefined ? '' : `, ${name.suffix}`;
  if (givenInitials.length === 0) return `${family}${suffix}`;
  return `${family}${suffix}, ${givenInitials}`;
}

function apaNames(names: readonly CslName[] | undefined): string {
  const formatted = (names ?? []).map(apaName).filter((name) => name.length > 0);
  const first = formatted[0];
  if (first === undefined) return '';
  if (formatted.length === 1) return first;

  const second = formatted[1];
  if (formatted.length === 2) return second === undefined ? first : `${first}, & ${second}`;

  const last = formatted[formatted.length - 1];
  if (last === undefined) return formatted.join(', ');
  return `${formatted.slice(0, -1).join(', ')}, & ${last}`;
}

function ensurePeriod(value: string): string {
  return /[.!?]$/.test(value) ? value : `${value}.`;
}

function apaPages(page: string): string {
  return page.replace(/\s*[-\u2013]\s*/g, '\u2013');
}

function apaDate(item: CslItem): string {
  const issued = item.issued;
  if (issued === undefined) return 'n.d.';
  const year = yearOf(item);
  if (year === undefined) return 'n.d.';

  const monthPart = issued['date-parts']?.[0]?.[1];
  if (typeof monthPart === 'number' && monthPart >= 1 && monthPart <= 12) {
    const monthName = MONTHS[monthPart - 1];
    if (monthName !== undefined) return `${year}, ${monthName}`;
  }
  return String(year);
}

/** APA 7th edition, close enough for export and copy-paste. */
export function formatApa(item: CslItem): string {
  const parts: string[] = [];
  const names = apaNames(item.author);

  if (names.length > 0) {
    parts.push(`${names} (${apaDate(item)}).`);
  } else {
    parts.push(`(${apaDate(item)}).`);
  }

  parts.push(ensurePeriod(item.title ?? 'Untitled'));

  if (item['container-title'] !== undefined) {
    let container = item['container-title'];
    if (item.volume !== undefined) {
      container += `, ${item.volume}`;
      if (item.issue !== undefined) container += `(${item.issue})`;
    } else if (item.issue !== undefined) {
      container += `, ${item.issue}`;
    }
    if (item.page !== undefined) container += `, ${apaPages(item.page)}`;
    parts.push(ensurePeriod(container));
  }

  if (item.publisher !== undefined) {
    const place = item['publisher-place'];
    parts.push(ensurePeriod(place === undefined ? item.publisher : `${place}: ${item.publisher}`));
  }

  if (item.DOI !== undefined) {
    const doi = item.DOI.replace(/^https?:\/\/doi\.org\//, '');
    parts.push(`https://doi.org/${doi}`);
  } else if (item.URL !== undefined) {
    parts.push(item.URL);
  }

  return parts.join(' ').replace(/\s+/g, ' ').trim();
}
