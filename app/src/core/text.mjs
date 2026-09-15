export function tokenizeWithOffsets(text) {
  const words = [];
  const expression = /\S+/gu;
  let match;
  while ((match = expression.exec(text)) !== null) {
    words.push({
      index: words.length,
      text: match[0],
      charStart: match.index,
      charEnd: match.index + match[0].length,
      sentenceEnd: /[.!?…][\]"')»”]*$/u.test(match[0]),
      clauseEnd: /[,;:][\]"')»”]*$/u.test(match[0]),
    });
  }
  return words;
}

export function cleanNarration(text) {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n+ */g, '\n\n')
    .trim();
}

export function excerptFromWords(words, startIndex, endIndex) {
  return words.slice(startIndex, endIndex + 1).map((word) => word.text).join(' ');
}

export function clamp(value, minimum, maximum) {
  return Math.min(maximum, Math.max(minimum, value));
}

export function escapeXml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

export function wrapText(value, maxCharacters = 42, maxLines = 5) {
  const tokens = value.split(/\s+/u);
  const lines = [];
  let line = '';
  for (const token of tokens) {
    const candidate = line ? `${line} ${token}` : token;
    if (candidate.length > maxCharacters && line) {
      lines.push(line);
      line = token;
    } else {
      line = candidate;
    }
    if (lines.length === maxLines) break;
  }
  if (line && lines.length < maxLines) lines.push(line);
  const consumed = lines.join(' ').length;
  if (consumed < value.length && lines.length) lines[lines.length - 1] = `${lines.at(-1).replace(/[.…]*$/u, '')}…`;
  return lines;
}
