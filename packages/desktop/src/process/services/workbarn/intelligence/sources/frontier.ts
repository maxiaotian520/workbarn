import type { IntelCategory } from '@/common/types/intelligence';
import type { CatalogSource } from './catalog';

type Row = [id: string, name: string, category: IntelCategory, url: string];

const feeds: Row[] = [
  ['ieee-robotics', 'IEEE Spectrum Robotics', 'ai', 'https://spectrum.ieee.org/feeds/topic/robotics.rss'],
  ['nature-biotech', 'Nature Biotechnology', 'science', 'https://www.nature.com/nbt.rss'],
  ['nature-genetics', 'Nature Genetics', 'science', 'https://www.nature.com/ng.rss'],
  ['nature-physics', 'Nature Physics', 'science', 'https://www.nature.com/nphys.rss'],
  ['phys-biotech', 'Phys.org Biotechnology', 'science', 'https://phys.org/rss-feed/biology-news/biotechnology/'],
  ['phys-quantum', 'Phys.org Quantum Physics', 'science', 'https://phys.org/rss-feed/physics-news/quantum-physics/'],
  ['sciencedaily-genes', 'ScienceDaily Genes', 'science', 'https://www.sciencedaily.com/rss/health_medicine/genes.xml'],
  ['arxiv-robotics', 'arXiv Robotics (preprints)', 'ai', 'https://rss.arxiv.org/rss/cs.RO'],
  [
    'arxiv-physics',
    'arXiv Quantum and Materials (preprints)',
    'science',
    'https://rss.arxiv.org/rss/quant-ph+cond-mat.mtrl-sci',
  ],
];

/** Search feeds discover small publishers and video announcements; they are never independent confirmation. */
const searches: [string, string, IntelCategory, string, boolean?][] = [
  ['robotics-discovery', 'Robotics discovery', 'ai', '(Optimus OR humanoid robot OR robotics demonstration) when:7d'],
  ['robotics-discovery-zh', '机器人线索', 'ai', '(人形机器人 OR 具身智能 OR 特斯拉机器人) when:7d', true],
  [
    'biology-discovery',
    'Biotechnology discovery',
    'science',
    '(gene editing OR CRISPR OR synthetic biology OR cell therapy) research when:7d',
  ],
  [
    'physics-discovery',
    'Physics discovery',
    'science',
    '(quantum experiment OR fusion experiment OR new material) research when:7d',
  ],
];

/** Specialized research alongside general news: keep low publicity separate from low scientific value. */
export const FRONTIER_SOURCES: CatalogSource[] = [
  ...feeds.map(
    ([id, name, category, url]): CatalogSource => ({
      id,
      name,
      category,
      url,
      official: false,
      kind: 'feed',
      lang: 'en',
    })
  ),
  {
    id: 'biology-papers',
    name: 'Gene editing and biotechnology papers (Europe PMC)',
    category: 'science',
    url:
      'https://www.ebi.ac.uk/europepmc/webservices/rest/search?format=json&resultType=core&pageSize=50&query=' +
      encodeURIComponent(
        '(TITLE_ABS:"gene editing" OR TITLE_ABS:"base editing" OR TITLE_ABS:"prime editing" OR TITLE_ABS:"synthetic biology" OR TITLE_ABS:"cell therapy") FIRST_PDATE:[1900-01-01 TO NOW] sort_date:y'
      ),
    official: false,
    kind: 'papers',
    lang: 'en',
  },
  ...searches.map(
    ([id, name, category, query, chinese]): CatalogSource => ({
      id,
      name,
      category,
      url:
        'https://news.google.com/rss/search?q=' +
        encodeURIComponent(query) +
        (chinese ? '&hl=zh-CN&gl=CN&ceid=CN:zh-Hans' : '&hl=en-US&gl=US&ceid=US:en'),
      official: false,
      kind: 'feed',
      lang: chinese ? 'zh' : 'en',
    })
  ),
];
