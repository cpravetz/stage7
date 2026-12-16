export const VERSE_A = [
  'I {{v}} by {{p}} till {{t}} went quiet',
  'I told myself {{n}} would hold this time',
  'I kept {{n}} where you could see it from the street',
  'I let {{t}} do the talking, which is worse than lying',
  'I counted the hours like they were mine to spend',
  'I said I was fine, which is a kind of lie',
];

export const VERSE_B = [
  'You said {{n}} would hold, and I believed you then',
  'I {{v}} until {{p}} gave up and I did too',
  'I am still out here, out of reach of {{p}}',
  '{{n}} is still here, and {{t}} is the proof',
  'Nothing in the world was ever going to be enough',
  'Every road out of {{p}} was a reason to {{r}}',
];

export const CHORUS_SETS = [
  ['Take me back to {{p}}', 'I am still your {{r}}, coming home'],
  ['Hold {{n}} a little longer', 'I am not done, I am not done'],
  ['If I had one more night', 'I would spend every one of them on you'],
  ['Do not let {{t}} decide', 'Follow me to {{p}}, I will get you through'],
];

export const BRIDGE_LINES = [
  'And if {{n}} is gone and the road is shut behind you,',
  'I will still be the one who kept the door open,',
  'So tell me honestly what it is you want',
  'Because I am not doing this halfway',
];

export const INTRO_LINES = ['One more before the day starts', 'Say it now, before the lights come up'];

export const OUTRO_LINES = ['And that is how {{n}} ended up on the shelf', 'Same as before, same as now, nothing left but myself'];

export const SECTION_LABEL = /^\s*[\[(]?\s*(intro|verse|pre|chorus|refrain|hook|bridge|breakdown|drop|outro|interlude|instrumental|tag|coda|post)\b[^\])\n]*[\])]?\s*:?\s*$/i;

export const SECTION_BOUNDARY = /\b(chorus|refrain|hook|bridge|tag|outro|intro)\b/i;
