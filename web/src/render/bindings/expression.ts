type ExpressionValue = boolean | number | bigint | string;
type Numeric = number | bigint;
type Result<T> = { ok: true; value: T } | { ok: false; message: string };

// Unified ranks exponent and modulo together and evaluates equal-ranked operators left to right.
const precedence = {
  OR: 1, XOR: 2, AND: 3,
  "==": 4, "!=": 4, ">": 5, ">=": 5, "<": 5, "<=": 5,
  "+": 6, "-": 6, "*": 7, "/": 7, "^": 8, "%": 8,
} as const;

type Binary = keyof typeof precedence;
type Unary = "NOT" | "-" | "+";
type Node =
  | { kind: "literal"; value: ExpressionValue }
  | { kind: "tag"; reference: string }
  | { kind: "unary"; operator: Unary; operand: Node }
  | { kind: "binary"; operator: Binary; left: Node; right: Node }
  | { kind: "bit"; operator: string; width: number; left: Node; right?: Node };

export interface CompiledExpression {
  readonly root: Node;
  readonly tags: readonly string[];
}

type Token = {
  kind: "number" | "string" | "word" | "tag" | "symbol" | "end";
  text: string;
  column: number;
};

class ExpressionError extends Error {}

class Parser {
  readonly tags = new Set<string>();
  private readonly lexer =
    /\s+|(?<number>0x[\da-f]+|0b[01]+|0o[0-7]+|(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)|(?<tag>'(?:[^']|'')*'|@[^<>@]+<[^<>]+>@)|(?<string>"(?:[^"]|"")*")|(?<word>[a-z][a-z0-9_]*)|[<>!=]=|[<>+*/^%(),-]/iy;
  private token: Token;

  constructor(private readonly source: string) {
    this.token = this.next();
  }

  parse(): Node {
    const root = this.parseBinary(1);
    if (this.token.kind !== "end") this.fail(`unexpected token "${this.token.text}"`);
    return root;
  }

  private parseBinary(minimum: number): Node {
    let left = this.parseOperand();
    while (true) {
      const { text } = this.token;
      if (!isBinary(text) || precedence[text] < minimum) return left;
      this.take();
      const right = this.parseBinary(precedence[text] + 1);
      left = { kind: "binary", operator: text, left, right };
    }
  }

  private parseOperand(): Node {
    const token = this.take();
    const { kind, text } = token;
    if (kind === "tag") {
      const reference = text.startsWith("'") ? text.slice(1, -1).replaceAll("''", "'") : text;
      if (!reference) this.fail("empty tag reference", token);
      this.tags.add(reference);
      return { kind: "tag", reference };
    }
    if (kind === "number") {
      const value = numeric(text);
      if (value === undefined) this.fail("number is out of range", token);
      return { kind: "literal", value };
    }
    if (kind === "string") return { kind: "literal", value: text.slice(1, -1).replaceAll('""', '"') };
    if (text === "TRUE" || text === "FALSE") return { kind: "literal", value: text === "TRUE" };
    if (text === "+" || text === "-") return { kind: "unary", operator: text, operand: this.parseOperand() };
    if (text === "(") return this.parseGroup();
    if (text === "NOT") {
      this.expect("(");
      return { kind: "unary", operator: "NOT", operand: this.parseGroup() };
    }
    const bit = /^(AND|OR|XOR|NOT|SL|SR)(8|16|32)$/.exec(text);
    if (bit) {
      const operator = bit[1]!;
      const width = Number(bit[2]);
      this.expect("(");
      const left = this.parseBinary(1);
      if (operator === "NOT") {
        this.expect(")");
        return { kind: "bit", operator, width, left };
      }
      this.expect(",");
      const right = this.parseGroup();
      return { kind: "bit", operator, width, left, right };
    }
    if (kind === "word") this.fail(`unknown operator "${text}"`, token);
    return this.fail("expected an operand", token);
  }

  private parseGroup(): Node {
    const operand = this.parseBinary(1);
    this.expect(")");
    return operand;
  }

  private expect(text: string): void {
    if (this.token.text !== text) this.fail(`expected '${text}'`);
    this.take();
  }

  private take(): Token {
    const token = this.token;
    this.token = this.next();
    return token;
  }

  private next(): Token {
    while (this.lexer.lastIndex < this.source.length) {
      const offset = this.lexer.lastIndex;
      const column = offset + 1;
      const match = this.lexer.exec(this.source);
      if (!match) {
        const char = this.source[offset];
        const description = char === "'" ? "unterminated tag reference"
          : char === "@" ? "invalid faceplate reference"
          : char === '"' ? "unterminated string literal"
          : `unexpected character "${char}"`;
        throw new ExpressionError(`At column ${column}, ${description}.`);
      }
      const text = match[0];
      if (match.groups?.number) return { kind: "number", text, column };
      if (match.groups?.tag) return { kind: "tag", text, column };
      if (match.groups?.string) return { kind: "string", text, column };
      if (match.groups?.word) return { kind: "word", text: text.toUpperCase(), column };
      if (!/^\s/.test(text)) return { kind: "symbol", text, column };
    }
    return { kind: "end", text: "", column: this.source.length + 1 };
  }

  private fail(message: string, token = this.token): never {
    throw new ExpressionError(`At column ${token.column}, ${message}.`);
  }
}

function isBinary(token: string): token is Binary {
  return Object.hasOwn(precedence, token);
}

export function compileExpression(source: string): { ok: true; expression: CompiledExpression } | { ok: false; message: string } {
  try {
    const parser = new Parser(source);
    const root = parser.parse();
    return { ok: true, expression: { root, tags: [...parser.tags] } };
  } catch (error) {
    return expressionFailure(error);
  }
}

export function evaluateExpression(expression: CompiledExpression, readTag: (reference: string) => unknown): Result<ExpressionValue> {
  try {
    return { ok: true, value: evaluateNode(expression.root, readTag) };
  } catch (error) {
    return expressionFailure(error);
  }
}

function expressionFailure(error: unknown): { ok: false; message: string } {
  if (error instanceof ExpressionError) return { ok: false, message: error.message };
  if (error instanceof RangeError) return { ok: false, message: "The expression exceeds the evaluator's nesting limit." };
  throw error;
}

function evaluateNode(node: Node, readTag: (reference: string) => unknown): ExpressionValue {
  switch (node.kind) {
    case "literal":
      return node.value;
    case "tag": {
      const value = readTag(node.reference);
      if (typeof value === "boolean" || typeof value === "string" || typeof value === "bigint") return value;
      if (typeof value === "number" && Number.isFinite(value)) return value;
      if (value === undefined) throw new ExpressionError(`Tag "${node.reference}" is unavailable.`);
      throw new ExpressionError(`Tag "${node.reference}" has no finite scalar value.`);
    }
    case "unary": {
      const value = evaluateNode(node.operand, readTag);
      if (node.operator === "NOT") return !truth(value);
      const number = requireNumeric(value);
      return node.operator === "-" ? -number : number;
    }
    case "binary":
      return evaluateBinary(node.operator, evaluateNode(node.left, readTag), evaluateNode(node.right, readTag));
    case "bit": {
      const left = BigInt.asUintN(node.width, integer(evaluateNode(node.left, readTag)));
      const right = node.right ? BigInt.asUintN(node.width, integer(evaluateNode(node.right, readTag))) : 0n;
      return Number(BigInt.asUintN(node.width, evaluateBit(node.operator, node.width, left, right)));
    }
  }
}

export function expressionTruth(value: ExpressionValue): boolean | undefined {
  const number = numeric(value);
  return number === undefined ? undefined : number !== 0 && number !== 0n;
}

function truth(value: ExpressionValue): boolean {
  const result = expressionTruth(value);
  if (result === undefined) throw new ExpressionError("A logical operator requires a numeric or Boolean operand.");
  return result;
}

function numeric(value: ExpressionValue): Numeric | undefined {
  if (typeof value === "boolean") return Number(value);
  if (typeof value === "bigint" || typeof value === "number") return value;

  const text = value.trim();
  if (/^[+-]?\d+$|^0(?:x[\da-f]+|b[01]+|o[0-7]+)$/i.test(text)) {
    const number = Number(text);
    return Number.isSafeInteger(number) ? number : BigInt(text);
  }
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) return undefined;
  const number = Number(text);
  return Number.isFinite(number) ? number : undefined;
}

function requireNumeric(value: ExpressionValue): Numeric {
  const number = numeric(value);
  if (number === undefined) throw new ExpressionError("The operator requires a numeric or Boolean operand.");
  return number;
}

function integer(value: ExpressionValue): bigint {
  const number = requireNumeric(value);
  return typeof number === "bigint" ? number : BigInt(Math.trunc(number));
}

function evaluateBinary(operator: Binary, left: ExpressionValue, right: ExpressionValue): ExpressionValue {
  switch (operator) {
    case "AND": return truth(left) && truth(right);
    case "OR": return truth(left) || truth(right);
    case "XOR": return truth(left) !== truth(right);
    case "==":
    case "!=": {
      let equal: boolean;
      if (typeof left === "string" || typeof right === "string") {
        // WinCC distinguishes the spelling "01" from both "1" and numeric 1.
        equal = String(left) === String(right);
      } else {
        const a = requireNumeric(left);
        const b = requireNumeric(right);
        equal = a <= b && a >= b;
      }
      return operator === "==" ? equal : !equal;
    }
  }
  const a = requireNumeric(left);
  const b = requireNumeric(right);
  switch (operator) {
    case ">": return a > b;
    case ">=": return a >= b;
    case "<": return a < b;
    case "<=": return a <= b;
  }
  const x = Number(a);
  const y = Number(b);
  let value: number;
  switch (operator) {
    case "+": value = x + y; break;
    case "-": value = x - y; break;
    case "*": value = x * y; break;
    case "/": value = x / y; break;
    case "^": value = x ** y; break;
    case "%": value = x % y; break;
  }
  if (!Number.isFinite(value)) throw new ExpressionError("The arithmetic result is not finite.");
  return value;
}

function evaluateBit(operator: string, width: number, left: bigint, right: bigint): bigint {
  switch (operator) {
    case "AND": return left & right;
    case "OR": return left | right;
    case "XOR": return left ^ right;
    case "NOT": return ~left;
    case "SL": return right >= BigInt(width) ? 0n : left << right;
    case "SR": return right >= BigInt(width) ? 0n : left >> right;
    default: throw new ExpressionError(`Unknown bitwise operator "${operator}".`);
  }
}
