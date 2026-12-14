export function estimateSyllables(value: string): number {
  const word = String(value).toLowerCase().replace(/[^a-z']/g, '');
  if (!word) return 0;
  const groups = word.match(/[aeiouy]+/g);
  let count = groups ? groups.length : 1;
  if (word.endsWith('e') && !word.endsWith('le') && count > 1) count -= 1;
  return Math.max(1, count);
}

export function endSyllables(line: string): number[] {
  const words = line.split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const tail = words.slice(-2);
  return tail.map(estimateSyllables);
}

export function rhymeKey(line: string): string {
  const words = line.split(/\s+/).filter(Boolean);
  if (!words.length) return '';
  const word = words[words.length - 1].toLowerCase().replace(/[^a-z]/g, '');
  return word.length >= 3 ? word.slice(-3) : word;
}

export { SECTION_LABEL, SECTION_BOUNDARY } from '../data/templates';
