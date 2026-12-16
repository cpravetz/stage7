export function parseFraction(value: string | number): { numerator: bigint; denominator: bigint } | null {
  const raw = String(value).trim();
  const normalize = (top: bigint, bottom: bigint): { numerator: bigint; denominator: bigint } | null => {
    if (bottom === 0n) return null;
    if (bottom < 0n) {
      top = -top;
      bottom = -bottom;
    }
    let left = top < 0n ? -top : top;
    let right = bottom;
    while (right !== 0n) {
      const remainder = left % right;
      left = right;
      right = remainder;
    }
    const divisor = left || 1n;
    return { numerator: top / divisor, denominator: bottom / divisor };
  };
  const mixed = raw.match(/^(-?\d+)\s+(\d+)\s*\/\s*(\d+)$/);
  if (mixed) {
    const whole = BigInt(mixed[1]);
    const part = BigInt(mixed[2]);
    const denominator = BigInt(mixed[3]);
    const sign = whole < 0n ? -1n : 1n;
    const numerator = (whole < 0n ? -whole : whole) * denominator + part;
    return normalize(sign * numerator, denominator);
  }
  const match = raw.match(/^(-?\d+(?:\.\d+)?)\s*\/\s*(-?\d+(?:\.\d+)?)$/);
  if (!match) return null;
  const parseDecimal = (part: string): { numerator: bigint; denominator: bigint } => {
    const negative = part.startsWith('-');
    const unsigned = negative ? part.slice(1) : part;
    const pieces = unsigned.split('.');
    const scale = 10n ** BigInt((pieces[1] || '').length);
    const numerator = BigInt(pieces[0]) * scale + BigInt(pieces[1] || '0');
    return { numerator: negative ? -numerator : numerator, denominator: scale };
  };
  const numerator = parseDecimal(match[1]);
  const denominator = parseDecimal(match[2]);
  return normalize(
    numerator.numerator * denominator.denominator,
    numerator.denominator * denominator.numerator,
  );
}

export function fractionTokens(value: string | number): Array<{ text: string; value: { numerator: bigint; denominator: bigint } }> {
  const matches = String(value || '').match(/-?\d+\s+\d+\s*\/\s*\d+|-?\d+(?:\.\d+)?\s*\/\s*-?\d+(?:\.\d+)?/g) || [];
  return matches.map((text) => ({ text: text.replace(/\s+/g, ' ').trim(), value: parseFraction(text)! }))
    .filter((match) => match.value);
}

export function parseChoiceValue(value: string | number): { numerator: bigint; denominator: bigint } | null {
  const text = String(value || '').trim();
  const direct = parseFraction(text)
    || (/^-?\d+(?:\.\d+)?$/.test(text) ? parseFraction(text + '/1') : null);
  if (direct) return direct;
  const tokens = fractionTokens(text);
  return tokens.length === 1 ? tokens[0].value : null;
}

export function fractionsEqual(left: { numerator: bigint; denominator: bigint }, right: { numerator: bigint; denominator: bigint }): boolean {
  return left.numerator * right.denominator === right.numerator * left.denominator;
}

export function compareFractions(left: { numerator: bigint; denominator: bigint }, right: { numerator: bigint; denominator: bigint }): number {
  const difference = left.numerator * right.denominator - right.numerator * left.denominator;
  return difference < 0n ? -1 : difference > 0n ? 1 : 0;
}

export function subtractFractions(left: { numerator: bigint; denominator: bigint }, right: { numerator: bigint; denominator: bigint }): { numerator: bigint; denominator: bigint } {
  return parseFraction(
    String(left.numerator * right.denominator - right.numerator * left.denominator)
      + '/' + String(left.denominator * right.denominator),
  )!;
}

export function multiplyFractions(left: { numerator: bigint; denominator: bigint }, right: { numerator: bigint; denominator: bigint }): { numerator: bigint; denominator: bigint } {
  return parseFraction(
    String(left.numerator * right.numerator) + '/' + String(left.denominator * right.denominator),
  )!;
}

export function divideFractions(left: { numerator: bigint; denominator: bigint }, right: { numerator: bigint; denominator: bigint }): { numerator: bigint; denominator: bigint } | null {
  return right.numerator === 0n
    ? null
    : parseFraction(
        String(left.numerator * right.denominator) + '/' + String(left.denominator * right.numerator),
      );
}

export function evaluateMultiplyDivide(expression: string): { numerator: bigint; denominator: bigint } | null {
  const normalized = expression.replace(/\s+/g, '');
  const tokens = normalized.match(/\d+|[*/]/g) || [];
  if (tokens.join('') !== normalized || tokens.length === 0 || tokens.length % 2 === 0) return null;
  let value = parseFraction(tokens[0] + '/1');
  if (!value) return null;
  for (let index = 1; index < tokens.length; index += 2) {
    const right = parseFraction(tokens[index + 1] + '/1');
    if (!right) return null;
    value = tokens[index] === '*'
      ? multiplyFractions(value, right)
      : divideFractions(value, right);
    if (!value) return null;
  }
  return value;
}
