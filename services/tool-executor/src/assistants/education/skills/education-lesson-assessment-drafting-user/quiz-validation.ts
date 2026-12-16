// @ts-nocheck
import {
  parseFraction,
  fractionTokens,
  parseChoiceValue,
  fractionsEqual,
  compareFractions,
  subtractFractions,
  multiplyFractions,
  divideFractions,
  evaluateMultiplyDivide,
} from './fraction-helpers';

export function hasPlaceholder(value: unknown): boolean {
  if (typeof value === 'string') {
    return /(?:\.\.\.|\[[^\]]+\]|\b(?:placeholder|todo|tbd)\b|\bavailable in (?:the )?teacher (?:version|key)\b|\bsee (?:the )?teacher(?:'s)? (?:version|key)\b|\bprovided separately\b)/i.test(value);
  }
  if (Array.isArray(value)) return value.some(hasPlaceholder);
  if (value && typeof value === 'object') return Object.values(value).some(hasPlaceholder);
  return false;
}

export function verifyUniqueChoice(
  choices: unknown[],
  index: number,
  number: number,
  description: string,
  predicate: (value: { numerator: bigint; denominator: bigint }) => boolean,
  issues: string[],
  answerKey: unknown[],
): void {
  const correctChoices = choices.filter((choice) => {
    const value = parseChoiceValue((choice as Record<string, unknown>)?.text);
    return value !== null && predicate(value);
  });
  if (correctChoices.length !== 1) {
    issues.push(`Question ${number} must have exactly one choice ${description}; found ${correctChoices.length}`);
  } else if (answerKey?.[index]?.answer !== (correctChoices[0] as Record<string, unknown>)?.label) {
    issues.push(`Question ${number} answer key must select the choice ${description}`);
  }
}

export function validateGeneratedQuiz(
  content: unknown,
  requestedQuestionCount: number,
  quizType: string,
  subject: string,
  topic: string,
): string[] {
  const issues: string[] = [];
  if (!content || typeof content !== 'object') return ['generator did not return a JSON object'];
  const questions = (content as Record<string, unknown>).questions;
  const answerKey = (content as Record<string, unknown>).answerKey;
  if (!Array.isArray(questions) || questions.length !== requestedQuestionCount) {
    issues.push(`questions must contain exactly ${requestedQuestionCount} items`);
  }
  if (!Array.isArray(answerKey) || answerKey.length !== requestedQuestionCount) {
    issues.push(`answerKey must contain exactly ${requestedQuestionCount} entries`);
  }
  const mathContext = /math|fraction/i.test(subject + ' ' + topic);
  if (Array.isArray(questions)) {
    questions.forEach((question, index) => {
      const number = index + 1;
      if (!question || (question as Record<string, unknown>).number !== number) issues.push(`questions[${index}].number must be ${number}`);
      const q = question as Record<string, unknown>;
      if (!['multiple-choice', 'short-answer'].includes(q?.type as string)) {
        issues.push(`questions[${index}].type must be multiple-choice or short-answer`);
      }
      if (typeof q?.stem !== 'string' || !q.stem.trim()) issues.push(`questions[${index}].stem must be non-empty`);
      if (!Number.isFinite(q?.points as number) || (q.points as number) < 1) issues.push(`questions[${index}].points must be a positive number`);
      if (question && hasPlaceholder(question)) issues.push(`questions[${index}] contains placeholder text`);
      if (quizType === 'multiple-choice' && q?.type !== 'multiple-choice') {
        issues.push(`questions[${index}].type must be multiple-choice`);
      }
      if (q?.type === 'multiple-choice') {
        const choices = q?.choices;
        const labels = Array.isArray(choices) ? choices.map((choice) => (choice as Record<string, unknown>)?.label) : [];
        const choiceTexts = Array.isArray(choices) ? choices.map((choice) => (choice as Record<string, unknown>)?.text) : [];
        if (!Array.isArray(choices) || choices.length !== 4 || labels.join(',') !== 'A,B,C,D') {
          issues.push(`questions[${index}] must have four choices labelled A, B, C, and D`);
        }
        const normalizedChoiceTexts = choiceTexts.map((text) => typeof text === 'string' ? text.trim().toLowerCase() : '');
        if (
          choiceTexts.some((text) => typeof text !== 'string' || !text.trim())
          || new Set(normalizedChoiceTexts).size !== 4
        ) {
          issues.push(`questions[${index}] choices must be four distinct, non-empty options`);
        }
        if (mathContext && Array.isArray(choices) && typeof q?.stem === 'string') {
          const stem = q.stem as string;
          const inverseAddition = stem.match(/equal to\s+(-?\d+\s*\/\s*\d+)\s+when added to\s+(-?\d+\s*\/\s*\d+)/i);
          if (inverseAddition) {
            const target = parseFraction(inverseAddition[1]);
            const addend = parseFraction(inverseAddition[2]);
            const expected = target && addend ? subtractFractions(target, addend) : null;
            if (expected) {
              verifyUniqueChoice(choices as unknown[], index, number, `satisfying ${inverseAddition[2]} + x = ${inverseAddition[1]}`, (value) => fractionsEqual(value, expected), issues, answerKey as unknown[]);
            }
          } else if (!/added to/i.test(stem)) {
            const equivalentTo = stem.match(/(?:equivalent to|equal to)\s+(-?\d+\s*\/\s*\d+)/i);
            const expected = equivalentTo ? parseFraction(equivalentTo[1]) : null;
            if (expected) {
              verifyUniqueChoice(choices as unknown[], index, number, `equivalent to ${equivalentTo[1]}`, (value) => fractionsEqual(value, expected), issues, answerKey as unknown[]);
            }
          }
          const inequality = stem.match(/\b(greater|larger|more|less|smaller)\s+than\s+(-?\d+\s*\/\s*\d+)/i);
          if (inequality) {
            const threshold = parseFraction(inequality[2]);
            if (threshold) {
              const wantsGreater = /^(greater|larger|more)$/i.test(inequality[1]);
              verifyUniqueChoice(
                choices as unknown[],
                index,
                number,
                `${wantsGreater ? 'greater' : 'less'} than ${inequality[2]}`,
                (value) => wantsGreater ? compareFractions(value, threshold) > 0 : compareFractions(value, threshold) < 0,
                issues,
                answerKey as unknown[],
              );
            }
          }
          const product = stem.match(/(-?\d+\s*\/\s*\d+)\s*(?:of|times|by|[×x*])\s*(-?\d+\s*\/\s*\d+)/i) || stem.match(/(?:product of|multiply)\s+(-?\d+\s*\/\s*\d+)\s+(?:and|by)\s+(-?\d+\s*\/\s*\d+)/i);
          if (product) {
            const left = parseFraction(product[1]);
            const right = parseFraction(product[2]);
            const expected = left && right ? multiplyFractions(left, right) : null;
            if (expected) {
              verifyUniqueChoice(choices as unknown[], index, number, `equal to ${product[1]} of ${product[2]}`, (value) => fractionsEqual(value, expected), issues, answerKey as unknown[]);
            }
          }
          const groupQuantity = stem.match(/(-?\d+\s*\/\s*\d+)\s+of\s+(?:(?:a|the)\s+)?(?:group|whole|number|quantity|it|them)\s+(?:is(?:\s+equal to)?|equals?)\s+(-?\d+(?:\.\d+)?)/i);
          const asksForWhole = /\b(?:how many (?:groups|items|parts|people|objects)|what (?:is|was) the (?:whole|total|original number|number|quantity)|find|determine|calculate)\b|\bhow many\b.*\btotal\b/i.test(stem);
          const verifiedGroupQuantity = groupQuantity && asksForWhole;
          if (verifiedGroupQuantity) {
            const fraction = parseFraction(groupQuantity[1]);
            const amount = parseFraction(groupQuantity[2] + '/1');
            const expected = fraction && amount ? divideFractions(amount, fraction) : null;
            if (expected) {
              verifyUniqueChoice(choices as unknown[], index, number, `equal to the total implied by ${groupQuantity[1]} of a group being ${groupQuantity[2]}`, (value) => fractionsEqual(value, expected), issues, answerKey as unknown[]);
            }
          }
          const pairComparison = fractionTokens(stem);
          if (/compare/i.test(stem) && pairComparison.length >= 2) {
            const comparison = compareFractions(pairComparison[0].value, pairComparison[1].value);
            if (comparison !== 0) {
              const larger = comparison > 0 ? pairComparison[0] : pairComparison[1];
              verifyUniqueChoice(choices as unknown[], index, number, `equal to the larger fraction ${larger.text}`, (value) => fractionsEqual(value, larger.value), issues, answerKey as unknown[]);
            }
          }
          const supportedPattern = /(?:equivalent to|equal to|added to|greater than|larger than|more than|less than|smaller than|compare|of\b|how many groups?|\bproduct\b|\bmultiply\b|\btimes\b|[×*])/i.test(stem);
          const hasPairComparison = /compare/i.test(stem) && pairComparison.length >= 2;
          if (fractionTokens(stem).length > 0 && supportedPattern
            && !inverseAddition && !inequality && !product && !verifiedGroupQuantity
            && !hasPairComparison
            && !stem.match(/(?:equivalent to|equal to)\s+(-?\d+\s*\/\s*\d+)/i)) {
            issues.push(`Question ${number} uses a fraction operation this Skill cannot verify automatically`);
          }
        }
      }
    });
    if (quizType === 'mixed' && questions.length > 1 && new Set(questions.map((question) => (question as Record<string, unknown>)?.type)).size < 2) {
      issues.push('mixed quizzes must include at least two question types');
    }
  }
  if (Array.isArray(answerKey)) {
    answerKey.forEach((entry, index) => {
      const number = index + 1;
      if (!entry || (entry as Record<string, unknown>).number !== number) issues.push(`answerKey[${index}].number must be ${number}`);
      const e = entry as Record<string, unknown>;
      if (typeof e?.answer !== 'string' || !e.answer.trim()) issues.push(`answerKey[${index}].answer must be non-empty`);
      if (typeof e?.rationale !== 'string' || !e.rationale.trim()) issues.push(`answerKey[${index}].rationale must be non-empty`);
      if (entry && hasPlaceholder(entry)) issues.push(`answerKey[${index}] contains placeholder text`);
      if (questions?.[index]?.type === 'multiple-choice') {
        const choices = (questions[index] as Record<string, unknown>)?.choices;
        const labels = Array.isArray(choices) ? choices.map((choice) => (choice as Record<string, unknown>)?.label) : [];
        if (!labels.includes(e?.answer)) issues.push(`answerKey[${index}].answer must identify one of its question's choices`);
      }
    });
  }
  if (mathContext && Array.isArray(questions) && Array.isArray(answerKey)) {
    questions.forEach((question, index) => {
      const number = index + 1;
      const stem = typeof (question as Record<string, unknown>)?.stem === 'string' ? (question as Record<string, unknown>).stem as string : '';
      const answer = typeof (answerKey[index] as Record<string, unknown>)?.answer === 'string' ? (answerKey[index] as Record<string, unknown>).answer as string : '';
      const rationale = typeof (answerKey[index] as Record<string, unknown>)?.rationale === 'string' ? (answerKey[index] as Record<string, unknown>).rationale as string : '';
      const selectedChoice = (question as Record<string, unknown>).type === 'multiple-choice' && Array.isArray((question as Record<string, unknown>).choices)
        ? ((question as Record<string, unknown>).choices as unknown[]).find((choice) => (choice as Record<string, unknown>)?.label === answer)
        : null;
      const answerText = typeof (selectedChoice as Record<string, unknown>)?.text === 'string' ? (selectedChoice as Record<string, unknown>).text as string : answer;
      const additionPrompt = stem.match(/addition of\s+(-?\d+\s*\/\s*\d+)\s+and\s+(-?\d+\s*\/\s*\d+)/i);
      if (additionPrompt) {
        const left = parseFraction(additionPrompt[1]);
        const right = parseFraction(additionPrompt[2]);
        const answerFractions = fractionTokens(answerText);
        const hasLeft = left && answerFractions.some((token) => fractionsEqual(token.value, left));
        const hasRight = right && answerFractions.some((token) => fractionsEqual(token.value, right));
        if (!left || !right || !answerText.includes('+') || !hasLeft || !hasRight) {
          issues.push(`Question ${number} answer key must represent the requested fraction addition`);
        }
      }
      const comparisonValues = fractionTokens(stem);
      if (/\b(?:compare|larger|greater|smaller)\b/i.test(stem) && comparisonValues.length >= 2) {
        const left = comparisonValues[0].value;
        const right = comparisonValues[1].value;
        const comparison = compareFractions(left, right);
        if (comparison !== 0) {
          const larger = comparison > 0 ? comparisonValues[0] : comparisonValues[1];
          if (!fractionTokens(answerText).some((token) => fractionsEqual(token.value, larger.value))) {
            issues.push(`Question ${number} answer key must identify ${larger.text} as the larger fraction`);
          }
        }
        if (/parts per hundred/i.test(stem)) {
          const difference = subtractFractions(left, right);
          const expected = Math.abs(Number(difference.numerator) / Number(difference.denominator)) * 100;
          const reported = answerText.match(/\bby\s+(\d+(?:\.\d+)?)(?:\s+(\d+)\s*\/\s*(\d+))?\s+parts? per hundred/i);
          const actual = reported
            ? Number(reported[1]) + (reported[2] ? Number(reported[2]) / Number(reported[3]) : 0)
            : Number.NaN;
          if (!Number.isFinite(actual) || !Number.isFinite(expected) || Math.abs(actual - expected) > 0.02) {
            issues.push(`Question ${number} answer key must give the correct difference in parts per hundred`);
          }
        }
      }
      const rationalEquality = /(-?\d+(?:\.\d+)?\s*\/\s*-?\d+(?:\.\d+)?)\s*,?\s+(?:(?:(?:which\s+)?is\s+(?:(?:already|exactly)\s+)?(?:(?:equal to|equivalent to)\s+)?)|(?:becomes?|equals?)\s+)(-?\d+(?:\.\d+)?\s*\/\s*-?\d+(?:\.\d+)?)/gi;
      for (const text of [answerText, rationale]) {
        let match;
        while ((match = rationalEquality.exec(text)) !== null) {
          const left = parseFraction(match[1]);
          const right = parseFraction(match[2]);
          if (!left || !right || !fractionsEqual(left, right)) {
            issues.push(`Question ${number} answer key contains a false fraction equivalence: ${match[1]} and ${match[2]}`);
          }
        }
        rationalEquality.lastIndex = 0;
      }
      const arithmeticEquality = /(-?\d+\s*\/\s*\d+)\s*([+-])\s*(-?\d+\s*\/\s*\d+)\s*=\s*(-?\d+\s*\/\s*\d+)/g;
      let equation;
      while ((equation = arithmeticEquality.exec(rationale)) !== null) {
        const left = parseFraction(equation[1]);
        const right = parseFraction(equation[3]);
        const result = parseFraction(equation[4]);
        if (!left || !right || !result) {
          issues.push(`Question ${number} answer key contains an invalid fraction calculation: ${equation[0]}`);
          continue;
        }
        const expected = equation[2] === '+'
          ? parseFraction(String(left.numerator * right.denominator + right.numerator * left.denominator)
            + '/' + String(left.denominator * right.denominator))
          : subtractFractions(left, right);
        if (!fractionsEqual(expected, result)) {
          issues.push(`Question ${number} answer key contains an incorrect fraction calculation: ${equation[0]}`);
        }
      }
      const multiplyDivideEquality = /([0-9*/\s]+)\s*=\s*(-?\d+\s*\/\s*\d+)/g;
      let operation;
      while ((operation = multiplyDivideEquality.exec(rationale)) !== null) {
        const expressionStart = operation.index + operation[0].indexOf(operation[1]);
        const precedingText = rationale.slice(0, expressionStart).trimEnd();
        if (/[0-9/*+.-]$/.test(precedingText)) continue;
        const evaluated = evaluateMultiplyDivide(operation[1]);
        const claimed = parseFraction(operation[2]);
        if (evaluated && claimed && !fractionsEqual(evaluated, claimed)) {
          issues.push(`Question ${number} answer key contains an incorrect fraction calculation: ${operation[0]}`);
        }
      }
    });
  }
  return issues;
}

export function normalizeGeneratedQuiz(content: unknown): unknown {
  if (content && typeof content === 'object' && Array.isArray((content as Record<string, unknown>).questions)) {
    ((content as Record<string, unknown>).questions as unknown[]).forEach((question) => {
      if (question && typeof question === 'object' && ((question as Record<string, unknown>).points === undefined || (question as Record<string, unknown>).points === null)) {
        (question as Record<string, unknown>).points = 1;
      }
    });
  }
  return content;
}
