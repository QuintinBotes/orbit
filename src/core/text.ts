/**
 * Text cut for a one-line view (an outcome, a gate reason, a finding in a list). The full text lives in the report;
 * the line must never end mid-word, because the clipped end is often the part that says what is wrong.
 */

/**
 * `text` unchanged when it fits in `max` characters; otherwise its whitespace collapsed and cut at the last word that
 * fits, followed by "...". A single token longer than `max` is cut where it must be.
 */
export function clipAtWord(text: string, max: number): string {
  if (text.length <= max) return text;
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  const room = Math.max(1, max - 3);
  // The cut is clean when the next character starts a new word; otherwise back up to the previous word end.
  let end = flat[room] === ' ' ? room : flat.lastIndexOf(' ', room);
  if (end <= 0) end = room;
  return `${flat.slice(0, end).replace(/[\s,;:]+$/, '')}...`;
}

/** Formatting and control characters that can hide content in an ordinary Markdown rendering. */
const invisibleCharacters = /[\p{Cf}\p{Default_Ignorable_Code_Point}\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu;

export function stripInvisible(text: string): string {
  return text.replace(invisibleCharacters, '');
}

export interface HiddenTextCounts {
  comment_chars: number;
  invisible_chars: number;
}

/** Strip issue comments outside fenced examples. Keep line boundaries so adjacent Markdown blocks stay separate. */
export function visibleIssueText(input: string): { text: string; counts: HiddenTextCounts; lines: number[] } {
  const counts = { comment_chars: 0, invisible_chars: 0 };
  const lines: number[] = [];
  let comment = false;
  let fence = '';
  const text = input.split(/\r?\n/).map((raw, index) => {
    let hidden = false;
    const line = raw.replace(invisibleCharacters, () => { counts.invisible_chars++; hidden = true; return ''; });
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    let visible = line;
    if (fence) {
      if (marker && marker[1]![0] === fence[0] && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = '';
    } else if (!comment && marker && (marker[1]![0] !== '`' || !marker[2]!.includes('`'))) {
      fence = marker[1]!;
    } else {
      visible = '';
      let pos = 0;
      while (pos < line.length) {
        const start = comment ? pos : line.indexOf('<!--', pos);
        if (start < 0) { visible += line.slice(pos); break; }
        visible += line.slice(pos, start);
        const end = line.indexOf('-->', comment ? start : start + 4);
        pos = end < 0 ? line.length : end + 3;
        comment = end < 0;
        hidden = true;
        counts.comment_chars += [...line.slice(start, pos)].length;
      }
    }
    if (hidden) lines.push(index + 1);
    return visible;
  }).join('\n');
  return { text, counts, lines };
}
