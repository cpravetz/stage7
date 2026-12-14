export const STRUCTURES = {
  standard: ['verse 1', 'chorus', 'verse 2', 'chorus', 'bridge', 'chorus'],
  'verse-chorus': ['verse 1', 'chorus', 'verse 2', 'chorus', 'bridge', 'chorus'],
  aaba: ['verse 1', 'verse 2', 'bridge', 'verse 3'],
  simple: ['verse 1', 'chorus', 'verse 2', 'chorus'],
  rap: ['intro', 'verse 1', 'chorus', 'verse 2', 'chorus', 'verse 3', 'outro'],
};

export const ROLE_PURPOSE = {
  chorus: 'The hook. States the central promise in the most repeatable form in the song; every chorus sings these exact words.',
  verse: 'Narration. Moves the story forward and earns the emotional turn the chorus pays off.',
  bridge: 'Contrast. Changes angle or texture so the return to the chorus lands as a release.',
  intro: 'Establishes the key, tempo and mood before the first line lands.',
  outro: 'Lets the last chord ring out and closes the loop opened by the intro.',
};

export function roleOf(name: string): string {
  const n = name.toLowerCase();
  if (n.indexOf('chorus') === 0) return 'chorus';
  if (n.indexOf('verse') === 0) return 'verse';
  if (n.indexOf('bridge') === 0) return 'bridge';
  if (n.indexOf('intro') === 0) return 'intro';
  if (n.indexOf('outro') === 0) return 'outro';
  return 'verse';
}
