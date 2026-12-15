// Text helpers shared by Pheme: entity decoding, tag stripping, whitespace, truncation and English stopwords.

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", hellip: "…", mdash: "—", ndash: "–",
  rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", sbquo: "‚", bdquo: "„", laquo: "«", raquo: "»",
  copy: "©", reg: "®", trade: "™", deg: "°", middot: "·", bull: "•", euro: "€", pound: "£", yen: "¥", cent: "¢",
  times: "×", divide: "÷", minus: "−", prime: "′", shy: "", zwj: "", zwnj: "", thinsp: " ", ensp: " ", emsp: " ",
  eacute: "é", egrave: "è", ecirc: "ê", aacute: "á", agrave: "à", acirc: "â", auml: "ä", ouml: "ö", uuml: "ü",
  oacute: "ó", iacute: "í", uacute: "ú", ntilde: "ñ", ccedil: "ç", szlig: "ß",
};

/** Decodes named, decimal and hex character references. Unknown names are left as they are. */
export function decodeEntities(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (whole, ref: string) => {
    if (ref[0] === "#") {
      const code = ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return "";
      return String.fromCodePoint(code);
    }
    const named = NAMED_ENTITIES[ref.toLowerCase()];
    return named ?? whole;
  });
}

/** Unwraps every CDATA section, keeping its content literally. */
export function unwrapCdata(s: string): { text: string; hadCdata: boolean } {
  if (!s.includes("<![CDATA[")) return { text: s, hadCdata: false };
  return { text: s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1"), hadCdata: true };
}

/** Removes markup and keeps the readable text. Script and style bodies are dropped, not kept as text. */
export function stripTags(html: string): string {
  const text = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|template|svg)\b[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<\/?(p|div|br|li|ul|ol|h[1-6]|tr|td|th|section|article|blockquote|pre|figure|figcaption|table|hr)\b[^>]*>/gi, "\n")
    .replace(/<\/?(td|th|dd|dt|img|input)\b[^>]*>/gi, " ")
    .replace(/<[^>]*>/g, ""); // inline tags join their text: "<a>bitcoin</a>." stays "bitcoin."
  return removeTagsFully(text);
}

/** Removes tags until none is left, so a nested one such as "<scr<b>ipt>" cannot leave a tag behind. */
function removeTagsFully(s: string): string {
  let out = s;
  for (let prev = ""; out !== prev; ) {
    prev = out;
    out = out.replace(/<[^>]*>/g, "");
  }
  return out;
}

export function collapseWhitespace(s: string): string {
  return s.replace(/[\s\u00a0\u200b]+/g, " ").trim();
}

/** XML or HTML fragment (possibly CDATA, possibly entity-escaped HTML) to one line of plain text. */
export function toPlainText(fragment: string): string {
  const { text, hadCdata } = unwrapCdata(fragment);
  // Inside CDATA the markup is literal; outside it, HTML arrives entity-escaped and needs one decode first.
  const markup = hadCdata ? text : decodeEntities(text);
  return collapseWhitespace(decodeEntities(stripTags(markup)));
}

/** Cuts at a word boundary and adds an ellipsis when the text was shortened. */
export function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  const cut = s.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.–—-]+$/, "")}…`;
}

export const STOPWORDS = new Set(
  (
    "a about above after again against all also am an and any are aren't as at be because been before being below between both but by can can't cannot could " +
    "couldn't did didn't do does doesn't doing don't down during each few for from further had hadn't has hasn't have haven't having he he'd he'll he's her here " +
    "here's hers herself him himself his how how's i i'd i'll i'm i've if in into is isn't it it's its itself just let's me more most mustn't my myself no nor not " +
    "of off on once only or other ought our ours ourselves out over own same shan't she she'd she'll she's should shouldn't so some such than that that's the their " +
    "theirs them themselves then there there's these they they'd they'll they're they've this those through to too under until up very was wasn't we we'd we'll " +
    "we're we've were weren't what what's when when's where where's which while who who's whom why why's will with won't would wouldn't you you'd you'll you're " +
    "you've your yours yourself yourselves via per said says say new one two get got like now just even still back year years week weeks day days today time " +
    "make made may might much many us use used using see well way want going go gets s t re ve ll d m im dont thats amp https http www com"
  ).split(" "),
);

