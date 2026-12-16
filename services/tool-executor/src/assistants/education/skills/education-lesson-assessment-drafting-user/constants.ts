export const BLOOM_LEVELS = [
  'Remember',
  'Understand',
  'Apply',
  'Analyze',
  'Evaluate',
  'Create',
] as const;

export const BLOOMS_VERBS: Record<string, string[]> = {
  Remember: ['list', 'define', 'identify', 'recall', 'name', 'state'],
  Understand: ['explain', 'describe', 'summarize', 'interpret', 'classify', 'compare'],
  Apply: ['solve', 'demonstrate', 'use', 'illustrate', 'construct', 'execute'],
  Analyze: ['analyze', 'differentiate', 'organize', 'attribute', 'deconstruct', 'examine'],
  Evaluate: ['evaluate', 'critique', 'justify', 'defend', 'assess', 'rank'],
  Create: ['design', 'construct', 'produce', 'invent', 'formulate', 'generate'],
};

export const ACTIVITY_TEMPLATES: Record<string, { name: string; steps: string[]; grouping: string }> = {
  discussion: { name: 'Socratic Seminar', steps: ['Pose open-ended question', 'Small group prep', 'Whole class dialogue', 'Reflection writing'], grouping: 'whole-class then small groups' },
  'group-work': { name: 'Jigsaw Activity', steps: ['Expert groups form', 'Research assigned subtopic', 'Teach home group', 'Synthesize'], grouping: 'expert groups → home groups' },
  lab: { name: 'Inquiry Lab', steps: ['Observe phenomenon', 'Form hypothesis', 'Design experiment', 'Collect data', 'Draw conclusions'], grouping: 'lab partners' },
  'project-based': { name: 'Mini-PBL', steps: ['Define driving question', 'Plan inquiry', 'Create product', 'Present findings', 'Reflect'], grouping: 'project teams' },
  game: { name: 'Review Game', steps: ['Form teams', 'Answer questions', 'Earn points', 'Debrief misconceptions'], grouping: 'competitive teams' },
  simulation: { name: 'Role-Play Simulation', steps: ['Assign roles', 'Brief scenario', 'Act out', 'Debrief decisions'], grouping: 'role-based groups' },
  writing: { name: 'Structured Writing', steps: ['Brainstorm', 'Outline', 'Draft', 'Peer review', 'Revise'], grouping: 'individual then pairs' },
  'digital-creation': { name: 'Multimedia Project', steps: ['Plan storyboard', 'Gather assets', 'Create in tool', 'Peer feedback', 'Publish/share'], grouping: 'individual or pairs' },
};

export const MULTIMEDIA_DEFINITIONS = [
  { type: 'video', purpose: 'Concept introduction or demonstration', duration: '3-5 min', source: 'Curated or teacher-created' },
  { type: 'simulation', purpose: 'Interactive exploration', tool: 'PhET, Gizmos, or custom', integration: 'Embedded in LMS' },
  { type: 'audio', purpose: 'Podcast/reading for accessibility', duration: '5-10 min', use: 'Differentiated instruction' },
  { type: 'interactive', purpose: 'Formative practice', tool: 'Nearpod, Pear Deck, Kahoot', timing: 'During guided practice' },
  { type: 'vr-ar', purpose: 'Immersive experience', tool: 'Google Expeditions, CoSpaces', note: 'Requires hardware access' },
] as const;

export const DEFAULT_MULTIMEDIA_FALLBACK = [{ type: 'video', purpose: 'Concept demo', duration: '3-5 min' }];

export const INTEGRATION_POINTS = [
  'Warm-up hook',
  'Direct instruction supplement',
  'Station rotation',
  'Homework flip',
];

export const ACCESSIBILITY_FEATURES = [
  'Closed captions',
  'Transcripts',
  'Audio descriptions',
  'Keyboard navigation',
];

export const SUPPORTED_TASKS = ['lesson-plan', 'quiz', 'activity', 'content', 'multimedia'] as const;

export const CONTENT_FORMATS = ['handout', 'slide-deck', 'worksheet', 'study-guide', 'anchor-chart'] as const;

export const QUIZ_TYPES = ['multiple-choice', 'mixed', 'formative', 'summative'] as const;

export const DIFFICULTY_LEVELS = ['easy', 'medium', 'hard', 'mixed'] as const;

export const ACTIVITY_TYPES = ['discussion', 'group-work', 'lab', 'project-based', 'game', 'simulation', 'writing', 'digital-creation'] as const;
