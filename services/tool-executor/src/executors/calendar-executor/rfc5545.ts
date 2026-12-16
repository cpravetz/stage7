export const CRLF = '\r\n';
const MAX_OCTETS = 75;
export const PRODID = '-//stage7//CalendarExecutor//EN';

// ---------------------------------------------------------------------------
// RFC 5545 text escaping
// ---------------------------------------------------------------------------

export function escapeText(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r\n/g, '\\n')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\n');
}

export function unescapeText(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === '\\' && i + 1 < value.length) {
      const next = value[i + 1];
      if (next === 'n' || next === 'N') {
        out += '\n';
        i++;
        continue;
      }
      if (next === '\\' || next === ';' || next === ',') {
        out += next;
        i++;
        continue;
      }
      out += next;
      i++;
      continue;
    }
    out += ch;
  }
  return out;
}

// ---------------------------------------------------------------------------
// RFC 5545 line folding (75 octets, continuation lines start with one space)
// ---------------------------------------------------------------------------

function foldLine(line: string): string[] {
  if (Buffer.byteLength(line, 'utf8') <= MAX_OCTETS) {
    return [line];
  }
  const parts: string[] = [];
  let current = '';
  let currentBytes = 0;
  let isFirst = true;
  for (const ch of line) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    const budget = isFirst ? MAX_OCTETS : MAX_OCTETS - 1;
    if (currentBytes + chBytes > budget) {
      parts.push(isFirst ? current : ` ${current}`);
      isFirst = false;
      current = ch;
      currentBytes = chBytes;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  parts.push(isFirst ? current : ` ${current}`);
  return parts;
}

export function unfoldLines(text: string): string[] {
  const physical = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const logical: string[] = [];
  for (const line of physical) {
    if (line === '') continue;
    if ((line.startsWith(' ') || line.startsWith('\t')) && logical.length > 0) {
      logical[logical.length - 1] += line.slice(1);
      continue;
    }
    logical.push(line);
  }
  return logical;
}

export function foldDocument(lines: string[]): string {
  const out: string[] = [];
  for (const line of lines) {
    for (const folded of foldLine(line)) {
      out.push(folded);
    }
  }
  return `${out.join(CRLF)}${CRLF}`;
}

export function calendarEnvelope(eventLines: string[][]): string[] {
  const lines: string[] = ['BEGIN:VCALENDAR', 'VERSION:2.0', `PRODID:${PRODID}`, 'CALSCALE:GREGORIAN'];
  for (const block of eventLines) {
    lines.push(...block);
  }
  lines.push('END:VCALENDAR');
  return lines;
}
