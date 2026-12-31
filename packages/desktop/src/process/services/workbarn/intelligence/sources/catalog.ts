import type { IntelCategory } from '@/common/types/intelligence';

/**
 * Where news comes from. `feed`: RSS or Atom. `sec`: the SEC's list of current 8-K filings. `kev`: CISA's list of
 * exploited vulnerabilities. `papers`: a search in Europe PMC.
 * `links`: a news page without a feed. `push`: accounts that deliver by themselves.
 */
export type CatalogSource = {
  id: string;
  name: string;
  url: string;
  category: IntelCategory;
  /** The publisher is the one that acts or decides, so its own page is primary. */
  official: boolean;
  kind: 'feed' | 'sec' | 'kev' | 'papers' | 'links' | 'push';
  lang: string;
  /** Only items whose title or text matches are sorted by the model; the rest is kept as history. */
  only?: RegExp;
};

type Row = [id: string, name: string, category: IntelCategory, url: string, lang?: string];
const feeds = (official: boolean, rows: Row[]): CatalogSource[] =>
  rows.map(([id, name, category, url, lang]) => ({
    id,
    name,
    category,
    url,
    official,
    kind: 'feed',
    lang: lang ?? 'en',
  }));

/** arXiv lists some 700 papers a day; only those that claim something notable are worth sorting. */
const NOTABLE_PAPER =
  /\b(frontier|open[- ]weight|foundation model|world model|superhuman|state[- ]of[- ]the[- ]art|scaling law|jailbreak|alignment|self[- ]improv\w*|dental|tooth|teeth|dentist\w*|orthodont\w*|intraoral)\b/i;

export const CATALOG: CatalogSource[] = [
  ...feeds(true, [
    ['openai', 'OpenAI', 'ai', 'https://openai.com/news/rss.xml'],
    ['deepmind', 'Google DeepMind', 'ai', 'https://deepmind.google/blog/rss.xml'],
    ['google-ai', 'Google AI', 'ai', 'https://blog.google/technology/ai/rss/'],
    ['mistral', 'Mistral AI', 'ai', 'https://mistral.ai/rss.xml'],
    ['nvidia', 'NVIDIA Newsroom', 'ai', 'https://nvidianews.nvidia.com/releases.xml'],
    ['meta-eng', 'Engineering at Meta', 'tech', 'https://engineering.fb.com/feed/'],
    ['github', 'GitHub Blog', 'tech', 'https://github.blog/feed/'],
    ['claude-code', 'Claude Code releases', 'ai', 'https://github.com/anthropics/claude-code/releases.atom'],
    ['codex', 'Codex releases', 'ai', 'https://github.com/openai/codex/releases.atom'],
    ['nasa', 'NASA', 'science', 'https://www.nasa.gov/feed/'],
    [
      'fda',
      'FDA',
      'science',
      'https://www.fda.gov/about-fda/contact-fda/stay-informed/rss-feeds/press-releases/rss.xml',
    ],
    ['who', 'WHO', 'science', 'https://www.who.int/rss-feeds/news-english.xml'],
    ['fed', 'Federal Reserve', 'economy', 'https://www.federalreserve.gov/feeds/press_all.xml'],
    ['bls', 'Bureau of Labor Statistics', 'economy', 'https://www.bls.gov/feed/bls_latest.rss'],
    ['bea', 'Bureau of Economic Analysis', 'economy', 'https://apps.bea.gov/rss/rss.xml'],
    ['eia', 'Energy Information Administration', 'economy', 'https://www.eia.gov/rss/press_rss.xml'],
    ['ecb', 'European Central Bank', 'economy', 'https://www.ecb.europa.eu/rss/press.html'],
    ['boj', 'Bank of Japan', 'economy', 'https://www.boj.or.jp/en/rss/whatsnew.xml'],
    ['sec-press', 'SEC press releases', 'economy', 'https://www.sec.gov/news/pressreleases.rss'],
    ['white-house', 'White House', 'world', 'https://www.whitehouse.gov/news/feed/'],
    [
      'defense',
      'U.S. Department of Defense',
      'world',
      'https://www.war.gov/DesktopModules/ArticleCS/RSS.ashx?ContentType=1&Site=945&max=10',
    ],
    ['un-news', 'UN News', 'world', 'https://news.un.org/feed/subscribe/en/news/all/rss.xml'],
    ['un-press', 'UN meetings and press releases', 'world', 'https://press.un.org/en/rss.xml'],
    ['iaea', 'IAEA', 'world', 'https://www.iaea.org/feeds/topnews'],
    ['cisa', 'CISA advisories', 'cyber', 'https://www.cisa.gov/cybersecurity-advisories/all.xml'],
  ]),
  ...feeds(false, [
    ['nature', 'Nature', 'science', 'https://www.nature.com/nature.rss'],
    ['science', 'Science', 'science', 'https://www.science.org/rss/news_current.xml'],
    ['nejm', 'NEJM', 'science', 'https://www.nejm.org/action/showFeed?jc=nejm&type=etoc&feed=rss'],
    ['stat', 'STAT', 'science', 'https://www.statnews.com/feed/'],
    ['physorg', 'Phys.org', 'science', 'https://phys.org/rss-feed/'],
    ['beckers-dental', "Becker's Dental Review", 'dental', 'https://www.beckersdental.com/feed/'],
    [
      'dental-economics',
      'Dental Economics',
      'dental',
      'https://www.dentaleconomics.com/__rss/website-scheduled-content.xml?input=%7B%22sectionAlias%22%3A%22home%22%7D',
    ],
    ['huggingface', 'Hugging Face', 'ai', 'https://huggingface.co/blog/feed.xml'],
    ['verge', 'The Verge', 'tech', 'https://www.theverge.com/rss/index.xml'],
    ['ars', 'Ars Technica', 'tech', 'https://feeds.arstechnica.com/arstechnica/index'],
    ['techcrunch', 'TechCrunch', 'tech', 'https://techcrunch.com/feed/'],
    ['hacker-news', 'Hacker News (200+ points)', 'tech', 'https://hnrss.org/frontpage?points=200'],
    ['lwn', 'LWN', 'tech', 'https://lwn.net/headlines/rss'],
    ['ithome', 'IT之家', 'tech', 'https://www.ithome.com/rss/', 'zh'],
    ['solidot', 'Solidot', 'tech', 'https://www.solidot.org/index.rss', 'zh'],
    ['qbitai', '量子位', 'ai', 'https://www.qbitai.com/feed', 'zh'],
    ['cnbc', 'CNBC', 'economy', 'https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114'],
    ['marketwatch', 'MarketWatch', 'economy', 'https://feeds.content.dowjones.io/public/rss/mw_topstories'],
    [
      'nyt-business',
      'New York Times Business',
      'business',
      'https://rss.nytimes.com/services/xml/rss/nyt/Business.xml',
    ],
    ['bbc-business', 'BBC Business', 'business', 'https://feeds.bbci.co.uk/news/business/rss.xml'],
    ['ft', 'Financial Times', 'business', 'https://www.ft.com/rss/home'],
    ['nikkei', 'Nikkei Asia', 'business', 'https://asia.nikkei.com/rss/feed/nar'],
    ['nyt-world', 'New York Times World', 'world', 'https://rss.nytimes.com/services/xml/rss/nyt/World.xml'],
    ['bbc-world', 'BBC World', 'world', 'https://feeds.bbci.co.uk/news/world/rss.xml'],
    ['guardian', 'The Guardian', 'world', 'https://www.theguardian.com/world/rss'],
    ['aljazeera', 'Al Jazeera', 'world', 'https://www.aljazeera.com/xml/rss/all.xml'],
    ['france24', 'France 24', 'world', 'https://www.france24.com/en/rss'],
    ['dw', 'Deutsche Welle', 'world', 'https://rss.dw.com/rdf/rss-en-all'],
    ['npr', 'NPR', 'world', 'https://feeds.npr.org/1001/rss.xml'],
    ['scmp', 'South China Morning Post', 'world', 'https://www.scmp.com/rss/91/feed'],
    ['bbc-zh', 'BBC 中文', 'world', 'https://feeds.bbci.co.uk/zhongwen/simp/rss.xml', 'zh'],
    ['rfi-zh', '法广中文', 'world', 'https://www.rfi.fr/cn/rss', 'zh'],
    ['defense-news', 'Defense News', 'world', 'https://www.defensenews.com/arc/outboundfeeds/rss/?outputType=xml'],
    ['breaking-defense', 'Breaking Defense', 'world', 'https://breakingdefense.com/feed/'],
    ['usni', 'USNI News', 'world', 'https://news.usni.org/feed'],
    ['twz', 'The War Zone', 'world', 'https://www.twz.com/feed'],
    ['bleeping', 'BleepingComputer', 'cyber', 'https://www.bleepingcomputer.com/feed/'],
    ['krebs', 'Krebs on Security', 'cyber', 'https://krebsonsecurity.com/feed/'],
    ['the-record', 'The Record', 'cyber', 'https://therecord.media/feed'],
    ['securityweek', 'SecurityWeek', 'cyber', 'https://www.securityweek.com/feed/'],
  ]),
  {
    id: 'arxiv',
    name: 'arXiv',
    category: 'ai',
    url: 'https://rss.arxiv.org/rss/cs.AI+cs.CL+cs.CV',
    official: false,
    kind: 'feed',
    lang: 'en',
    only: NOTABLE_PAPER,
  },
  {
    id: 'dental-papers',
    name: 'Dental journals (Europe PMC)',
    category: 'dental',
    url:
      'https://www.ebi.ac.uk/europepmc/webservices/rest/search?format=json&resultType=core&pageSize=50&query=' +
      encodeURIComponent(
        '(JOURNAL:"J Dent Res" OR JOURNAL:"J Dent" OR JOURNAL:"Dent Mater" OR JOURNAL:"Int J Oral Sci" OR JOURNAL:"J Prosthet Dent") sort_date:y'
      ),
    official: false,
    kind: 'papers',
    lang: 'en',
  },
  {
    id: 'anthropic',
    name: 'Anthropic',
    category: 'ai',
    url: 'https://www.anthropic.com/news',
    official: true,
    kind: 'links',
    lang: 'en',
  },
  {
    id: 'sec-8k',
    name: 'SEC EDGAR 8-K',
    category: 'business',
    url: 'https://www.sec.gov/cgi-bin/browse-edgar?action=getcurrent&type=8-K&owner=include&count=100&output=atom',
    official: true,
    kind: 'sec',
    lang: 'en',
  },
  {
    id: 'cisa-kev',
    name: 'CISA exploited vulnerabilities',
    category: 'cyber',
    url: 'https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json',
    official: true,
    kind: 'kev',
    lang: 'en',
  },
  {
    id: 'wire-push',
    name: 'Reuters, AP, Bloomberg, Axios, Politico (Bluesky)',
    category: 'world',
    url: 'wss://jetstream2.us-east.bsky.network/subscribe',
    official: false,
    kind: 'push',
    lang: 'en',
  },
];

/** Accounts followed by push, by handle; each handle is the publisher's own domain, which Bluesky checks. */
export const PUSH_ACCOUNTS: Record<string, string> = {
  'reuters.com': 'Reuters',
  'apnews.com': 'Associated Press',
  'bloomberg.com': 'Bloomberg',
  'axios.com': 'Axios',
  'politico.com': 'Politico',
};

export const sourceById = (id: string): CatalogSource | undefined => CATALOG.find((source) => source.id === id);
