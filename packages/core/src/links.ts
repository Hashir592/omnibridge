/** Endings a mail program turns into a link even with no http:// before them. */
const ENDINGS = new Set(
  (
    'com net org info biz uk eu ie de fr es nl pl us ca au co io me ly gl gd to app dev shop store ' +
    'online site website link click page web xyz top club live tv cc'
  ).split(' '),
);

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

/**
 * Whether a text links anywhere but to these websites and their subdomains (CS-6): a full address,
 * or a bare name a mail program makes a link of, an email address's among them. When in doubt it is
 * a link: the seller sees why the text was refused and can write it another way.
 */
export function hasOtherLink(text: string, sites: readonly string[]): boolean {
  const own = sites.flatMap((s) => hostOf(s) ?? []);
  const isOwn = (host: string | undefined) =>
    host !== undefined && own.some((o) => host === o || host.endsWith(`.${o}`));
  for (const [url] of text.matchAll(/[a-z][a-z0-9+.-]*:\/\/[^\s<>"]*/gi))
    // Not the end of the sentence it stands in.
    if (!isOwn(hostOf(url.replace(/[.,;:!?)\]'’]+$/, '')))) return true;
  for (const m of text.matchAll(/(?<![a-z0-9.-])((?:[a-z0-9-]+\.)+)([a-z]{2,24})(?![a-z0-9-])/gi)) {
    const [, names = '', ending = ''] = m;
    // "yesterday.To be safe" is a missing space, not a name.
    const oneCase = ending === ending.toLowerCase() || ending === ending.toUpperCase();
    const bare = ENDINGS.has(ending.toLowerCase()) && oneCase;
    if ((bare || /^www\./i.test(names)) && !isOwn(hostOf(`https://${names}${ending}`))) return true;
  }
  return false;
}
