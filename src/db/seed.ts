import type { Annotation, Note, Source } from '../lib/db/types';

/** Stub article rendered by the Reader until a real PDF pipeline exists. */
export interface StubParagraph {
  id: string;
  sentences: string[];
}

/**
 * Seed data shared by the in-memory repository and (indirectly) every route.
 * `src-001` is the stub article rendered by the Reader.
 */

export interface SampleArticleFixture {
  sourceId: string;
  title: string;
  authors: string[];
  venue: string;
  year: number;
  paragraphs: StubParagraph[];
}

const SPARSE_ROUTING: SampleArticleFixture = {
  sourceId: 'src-001',
  title: 'Sparse Routing in Transformer Language Models: An Empirical Study',
  authors: ['Mira Okafor', 'Tomas Lindqvist', 'Priya Raman'],
  venue: 'Transactions on Machine Learning Research',
  year: 2024,
  paragraphs: [
    {
      id: 'p1',
      sentences: [
        'Sparse routing has become a practical way to scale transformer language models without a proportional increase in computation.',
        'In this paper we study how routing decisions interact with training stability across three model sizes.',
        'We find that a small auxiliary load-balancing loss is sufficient to keep expert utilisation within a narrow band.',
      ],
    },
    {
      id: 'p2',
      sentences: [
        'We train all models on the same 120 billion token corpus and hold the optimiser schedule fixed across runs.',
        'Our sparse models use 64 experts with a top-2 routing policy and a fixed capacity factor.',
        'Dense baselines are matched for activated parameters so that comparisons reflect routing rather than scale.',
      ],
    },
    {
      id: 'p3',
      sentences: [
        'The sparse models reach the same validation loss as their dense counterparts with 38 percent fewer floating point operations per token.',
        'Gains are largest in the mid-sized regime, where routing entropy remains high throughout training.',
        'We do not observe the collapse in expert utilisation that earlier work reported at this scale.',
      ],
    },
    {
      id: 'p4',
      sentences: [
        'Ablations show that removing the balancing loss degrades perplexity by roughly five percent after 40 billion tokens.',
        'Routing stability also depends on the router initialisation, which we discuss in Section 5.',
        'We conclude that sparse routing is robust when the auxiliary loss and capacity factor are tuned together.',
      ],
    },
  ],
};

export const sampleArticle: SampleArticleFixture = SPARSE_ROUTING;

export const sampleArticleText: string = sampleArticle.paragraphs
  .map((paragraph) => paragraph.sentences.join(' '))
  .join('\n\n');

const seedSources: Source[] = [
  {
    id: 'src-001',
    title: sampleArticle.title,
    authors: sampleArticle.authors,
    year: sampleArticle.year,
    venue: sampleArticle.venue,
    status: 'read',
    tags: ['routing', 'transformers', 'efficiency'],
    kind: 'pdf',
    addedAt: '2026-10-02T09:14:00.000Z',
    pages: 18,
    progress: 1,
  },
  {
    id: 'src-002',
    title: 'Attention Is All You Need',
    authors: ['Ashish Vaswani', 'Noam Shazeer', 'Niki Parmar', 'Jakob Uszkoreit'],
    year: 2017,
    venue: 'NeurIPS',
    status: 'read',
    tags: ['transformers', 'foundational'],
    kind: 'doi',
    addedAt: '2026-09-18T16:40:00.000Z',
    pages: 11,
    progress: 1,
  },
  {
    id: 'src-003',
    title: 'Retrieval-Augmented Generation for Knowledge-Intensive NLP Tasks',
    authors: ['Patrick Lewis', 'Ethan Perez', 'Aleksandra Piktus'],
    year: 2020,
    venue: 'NeurIPS',
    status: 'reading',
    tags: ['retrieval', 'rag'],
    kind: 'arxiv',
    addedAt: '2026-10-27T08:05:00.000Z',
    pages: 19,
    progress: 0.42,
  },
  {
    id: 'src-004',
    title: 'The Unreasonable Effectiveness of Data',
    authors: ['Alon Halevy', 'Peter Norvig', 'Fernando Pereira'],
    year: 2009,
    venue: 'IEEE Intelligent Systems',
    status: 'read',
    tags: ['data', 'scaling'],
    kind: 'pdf',
    addedAt: '2026-08-30T11:22:00.000Z',
    pages: 8,
    progress: 1,
  },
  {
    id: 'src-005',
    title:
      'Switch Transformers: Scaling to Trillion Parameter Models with Simple and Efficient Sparsity',
    authors: ['William Fedus', 'Barret Zoph', 'Noam Shazeer'],
    year: 2022,
    venue: 'Journal of Machine Learning Research',
    status: 'queued',
    tags: ['mixture-of-experts', 'scaling'],
    kind: 'arxiv',
    addedAt: '2026-11-14T07:48:00.000Z',
    pages: 39,
    progress: 0,
  },
  {
    id: 'src-006',
    title: 'An Image is Worth 16x16 Words: Transformers for Image Recognition at Scale',
    authors: ['Alexey Dosovitskiy', 'Lucas Beyer', 'Alexander Kolesnikov'],
    year: 2021,
    venue: 'ICLR',
    status: 'read',
    tags: ['vision', 'transformers'],
    kind: 'pdf',
    addedAt: '2026-07-11T13:30:00.000Z',
    pages: 21,
    progress: 1,
  },
];

export const seedLibrary: Source[] = seedSources.map((source) => ({
  ...source,
  authors: [...source.authors],
  tags: [...source.tags],
}));

const seedNotes: Note[] = [
  {
    id: 'note-001',
    title: 'Routing stability depends on the auxiliary loss',
    body: 'Removing the balancing loss costs roughly five percent perplexity after 40 billion tokens [@okafor2024sparse]. This matches the ablation in [@fedus2022switch], though the capacity factor differs.\n\nOpen question: does the effect survive a different router initialisation?',
    sourceIds: ['src-001', 'src-005'],
    tags: ['routing', 'ablation'],
    updatedAt: '2026-11-19T14:12:00.000Z',
  },
  {
    id: 'note-002',
    title: 'Reading list for retrieval chapter',
    body: 'Start with the original RAG paper [@lewis2020retrievalaugmented], then revisit attention scaling [@vaswani2017attention]. The sparse routing result may explain part of the efficiency gap.',
    sourceIds: ['src-003', 'src-002'],
    tags: ['retrieval', 'reading-list'],
    updatedAt: '2026-11-17T09:03:00.000Z',
  },
];

export const seedNoteData: Note[] = seedNotes.map((note) => ({
  ...note,
  sourceIds: [...note.sourceIds],
  tags: [...note.tags],
}));

export const seedAnnotationData: Annotation[] = [
  {
    id: 'ann-001',
    sourceId: 'src-001',
    anchor: {
      sourceId: 'src-001',
      page: 1,
      rects: [],
      quote:
        'The sparse models reach the same validation loss as their dense counterparts with 38 percent fewer floating point operations per token.',
      prefix: 'training. ',
      suffix: ' Gains are largest in the mid-sized regime',
      charStart: 0,
      charEnd: 0,
      method: 'exact',
      confidence: 1,
    },
    comment: 'Central result — check the compute accounting in the appendix.',
    color: 'accent',
    createdAt: '2026-10-04T10:12:00.000Z',
  },
  {
    id: 'ann-002',
    sourceId: 'src-001',
    anchor: {
      sourceId: 'src-001',
      page: 1,
      rects: [],
      quote:
        'We do not observe the collapse in expert utilisation that earlier work reported at this scale.',
      prefix: 'throughout training. ',
      suffix: ' Ablations show that removing the balancing loss',
      charStart: 0,
      charEnd: 0,
      method: 'fuzzy',
      confidence: 0.94,
    },
    comment: 'Contradicts the 2021 expert-collapse result; worth a note.',
    color: 'warning',
    createdAt: '2026-10-05T08:44:00.000Z',
  },
];
