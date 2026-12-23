/** Every country's ending, and the common others: a mail program makes a link of `name.ru` too. */
const ENDINGS = new Set(
  (
    'ac ad ae af ag ai al am ao aq ar as at au aw ax az ba bb bd be bf bg bh bi bj bm bn bo br bs ' +
    'bt bw by bz ca cc cd cf cg ch ci ck cl cm cn co cr cu cv cw cx cy cz de dj dk dm do dz ec ee ' +
    'eg er es et eu fi fj fk fm fo fr ga gb gd ge gf gg gh gi gl gm gn gp gq gr gs gt gu gw gy hk ' +
    'hm hn hr ht hu id ie il im in io iq ir is it je jm jo jp ke kg kh ki km kn kp kr kw ky kz la ' +
    'lb lc li lk lr ls lt lu lv ly ma mc md me mg mh mk ml mm mn mo mp mq mr ms mt mu mv mw mx my ' +
    'mz na nc ne nf ng ni nl no np nr nu nz om pa pe pf pg ph pk pl pm pn pr ps pt pw py qa re ro ' +
    'rs ru rw sa sb sc sd se sg sh si sk sl sm sn so sr ss st su sv sx sy sz tc td tf tg th tj tk ' +
    'tl tm tn to tr tt tv tw tz ua ug uk us uy uz va vc ve vg vi vn vu wf ws ye yt za zm zw ' +
    'com net org info biz app dev shop store online site website link click page web xyz top club live'
  ).split(' '),
);
/** Country endings that also begin an English sentence: "yesterday.To be safe" misses a space. */
const SENTENCE_WORDS = new Set('Am As At Be By Do In Is It Me Mr Ms My No So To Us'.split(' '));

const hostOf = (url: string): string | undefined => {
  try {
    const u = new URL(url);
    if (!['http:', 'https:'].includes(u.protocol) || u.username !== '' || u.password !== '')
      return undefined;
    return u.hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return undefined;
  }
};

/** A name of two or more labels. Its last begins with a letter, so a number, date or time is none. */
const NAME = '(?:[a-z0-9-]+\\.)+[a-z][a-z0-9-]*[a-z0-9]';
const START = '(?<![a-z0-9.-])';
/** To the end of the address. A comma or backslash ends it: another may stand right behind. */
const URLS = /[a-z][a-z0-9+.-]*:\/\/[^\s<>",\\]*/gi;
/** `http:/name` and `http:name`, which a browser repairs. */
const BROKEN_URL = /https?:(?!\/\/)[\\/]*[a-z0-9]/i;
const MAILTO = /mailto:([^\s<>",\\?]*)/gi;
/** `//name`. */
const NO_SCHEME = /(?<![\\/])[\\/]{2,}([^\s<>",\\/?#]*\.[^\s<>",\\/?#]*)/g;
const AFTER_AT = new RegExp(`@(${NAME})`, 'gi');
/** `name/`, whatever the name ends in. */
const WITH_PATH = new RegExp(`${START}(${NAME})(?::\\d+)?/`, 'gi');
const NUMBERS_WITH_PATH = /(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\//;
const BARE = new RegExp(
  `${START}((?:[a-z0-9-]+\\.)+)(xn--[a-z0-9-]+|[a-z]{2,24})(?![a-z0-9-])`,
  'gi',
);

/** Whether a mail program takes `names` + `ending` for a website, given the text behind it. */
function isBareLink(names: string, ending: string, rest: string): boolean {
  const lower = ending.toLowerCase();
  if (/^www\./i.test(names) || lower.startsWith('xn--')) return true;
  if (!ENDINGS.has(lower)) return false;
  // "5.pm" and "10.30.pm" are times.
  if (/^(?:\d+\.){1,2}$/.test(names) && /^[ap]m$/.test(lower)) return false;
  const nextSentence =
    SENTENCE_WORDS.has(ending) &&
    /^[a-z0-9]+\.$/i.test(names) &&
    /^(?:['’][a-z]+)?\s+[\p{L}\p{N}]/u.test(rest);
  return !nextSentence;
}

/**
 * Whether a text links anywhere but to these websites and their subdomains (CS-6): a full address,
 * or a bare name a mail program makes a link of, an email address's among them. When in doubt it is
 * a link: the seller sees why the text was refused and can write it another way.
 */
export function hasOtherLink(text: string, sites: readonly string[]): boolean {
  const own = sites.flatMap((s) => hostOf(s) ?? []);
  const isOwn = (host: string | undefined) =>
    host !== undefined && own.some((o) => host === o || host.endsWith(`.${o}`));
  // Not the end of the sentence it stands in.
  const trimmed = (s: string) => s.replace(/[.,;:!?)\]'’]+$/, '');
  const elsewhere = (found: Iterable<RegExpMatchArray>, url: (part: string) => string) =>
    [...found].some((m) => !isOwn(hostOf(url(trimmed(m[1] ?? m[0])))));

  if (elsewhere(text.matchAll(URLS), (url) => url)) return true;
  if (BROKEN_URL.test(text)) return true;
  // What stands inside an address of the seller's own website is no name of its own.
  const rest = text.replace(URLS, ' ');
  const https = (name: string) => `https://${name}`;
  if (elsewhere(rest.matchAll(NO_SCHEME), https)) return true;
  if (elsewhere(rest.matchAll(WITH_PATH), https)) return true;
  if (NUMBERS_WITH_PATH.test(rest)) return true;
  if (elsewhere(text.matchAll(AFTER_AT), https)) return true;
  if (elsewhere(text.matchAll(MAILTO), (to) => https(to.split('@')[1] ?? ''))) return true;
  for (const m of text.matchAll(BARE)) {
    const [all, names = '', ending = ''] = m;
    if (
      isBareLink(names, ending, text.slice(m.index + all.length)) &&
      !isOwn(hostOf(https(names + ending)))
    )
      return true;
  }
  return false;
}
