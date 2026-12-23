/**
 * Code extraction utilities for parsing code from text (e.g., AI responses)
 *
 * Provides functions to extract code blocks, JSON data, and function definitions
 * from markdown-formatted text or AI-generated responses.
 */

/**
 * Yields the raw content of each fenced code block in order.
 *
 * Opening and closing fences are found separately, so text with many unclosed
 * fences is not searched again for each of them.
 */
function* codeBlocks(text: string, language?: string): Generator<string> {
  const langPattern = language ? `${language}\\s*` : '(?:\\w+\\s*)?';
  const opening = new RegExp(`\`\`\`${langPattern}\\r?\\n`, 'gi');
  const closing = /\r?\n```/g;
  let hasClosing = true;

  for (let open = opening.exec(text); open; open = opening.exec(text)) {
    const start = open.index + open[0].length;
    closing.lastIndex = start;
    const close = hasClosing ? closing.exec(text) : null;

    if (close) {
      yield text.slice(start, close.index);
      opening.lastIndex = close.index + close[0].length;
      continue;
    }

    hasClosing = false;
    // The line break that ended the opening fence may itself start the closing
    // one, leaving only whitespace in between
    if (text.startsWith('```', start)) {
      const fence = open[0].replace(/\r?\n$/, '');
      const lineBreak = fence.lastIndexOf('\n');
      if (lineBreak !== -1) {
        yield fence.slice(lineBreak + 1);
        return;
      }
    }
    opening.lastIndex = open.index + 1;
  }
}

/** The text from the first `open` to the last `close`, both included */
function outermost(
  text: string,
  open: string,
  close: string,
): string | undefined {
  const start = text.indexOf(open);
  const end = text.lastIndexOf(close);
  return start !== -1 && end > start ? text.slice(start, end + 1) : undefined;
}

/**
 * Finds the first `head` whose parameter list is closed by a `)` directly
 * followed by `tail`. `head` ends with the opening parenthesis.
 */
function findFunction(
  code: string,
  head: string,
  tail: string,
): { start: number; end: number } | null {
  const headRegex = new RegExp(head, 'gi');
  const tailRegex = new RegExp(tail, 'y');
  let close = -1;
  let end = -1;

  for (let match = headRegex.exec(code); match; match = headRegex.exec(code)) {
    const params = match.index + match[0].length;
    // Many heads can share one `)`, so its tail is only checked once
    if (close < params) {
      close = code.indexOf(')', params);
      if (close === -1) return null;
      tailRegex.lastIndex = close + 1;
      end = tailRegex.test(code) ? tailRegex.lastIndex : -1;
    }
    if (end !== -1) return { start: match.index, end };
    headRegex.lastIndex = match.index + 1;
  }
  return null;
}

/**
 * Extracts a code block from markdown-formatted text
 *
 * @param text - The text containing markdown code blocks
 * @param language - Optional language specifier to match (e.g., 'javascript', 'typescript', 'json')
 * @returns The extracted code without markdown delimiters, or empty string if not found
 *
 * @example
 * ```typescript
 * const code = extractCodeBlock(`
 * Here's the function:
 * \`\`\`javascript
 * function hello() {
 *   return 'world';
 * }
 * \`\`\`
 * `, 'javascript');
 * // Returns: "function hello() {\n  return 'world';\n}"
 * ```
 */
export function extractCodeBlock(text: string, language?: string): string {
  if (!text) {
    return '';
  }

  const [block] = codeBlocks(text, language);
  if (block) {
    return block.trim();
  }

  // If no markdown code block found, check for inline code
  const inlineRegex = /`([^`]+)`/;
  const inlineMatch = text.match(inlineRegex);
  if (inlineMatch?.[1]) {
    return inlineMatch[1].trim();
  }

  return '';
}

/**
 * Extracts and parses JSON from text, handling markdown code blocks
 *
 * @param text - The text containing JSON data
 * @returns The parsed JSON object
 * @throws {SyntaxError} If the JSON is invalid
 *
 * @example
 * ```typescript
 * const data = extractJSON<{ name: string }>(`
 * The result is:
 * \`\`\`json
 * {
 *   "name": "example"
 * }
 * \`\`\`
 * `);
 * // Returns: { name: "example" }
 * ```
 */
export function extractJSON<T = any>(text: string): T {
  if (!text) {
    throw new SyntaxError('Cannot extract JSON from empty text');
  }

  // First, try to extract from a JSON code block
  let jsonText = extractCodeBlock(text, 'json');

  // If no JSON code block, try to extract from any code block
  if (!jsonText) {
    jsonText = extractCodeBlock(text);
  }

  // If still no code block, try to find JSON in the raw text
  if (!jsonText) {
    // Look for a JSON object, then an array, then use the whole text
    jsonText =
      outermost(text, '{', '}') ?? outermost(text, '[', ']') ?? text.trim();
  }

  try {
    return JSON.parse(jsonText) as T;
  } catch (error) {
    throw new SyntaxError(
      `Failed to parse JSON: ${error instanceof Error ? error.message : 'Unknown error'}`,
    );
  }
}

/**
 * Extracts all code blocks from markdown-formatted text
 *
 * @param text - The text containing markdown code blocks
 * @param language - Optional language specifier to filter by
 * @returns Array of extracted code blocks
 *
 * @example
 * ```typescript
 * const blocks = extractAllCodeBlocks(`
 * \`\`\`javascript
 * const a = 1;
 * \`\`\`
 *
 * \`\`\`typescript
 * const b: number = 2;
 * \`\`\`
 * `);
 * // Returns: ["const a = 1;", "const b: number = 2;"]
 * ```
 */
export function extractAllCodeBlocks(
  text: string,
  language?: string,
): string[] {
  if (!text) {
    return [];
  }

  return [...codeBlocks(text, language)]
    .filter(Boolean)
    .map((block) => block.trim());
}

/**
 * Extracts a specific function definition from code
 *
 * @param code - The code containing function definitions
 * @param functionName - The name of the function to extract
 * @returns The function definition, or empty string if not found
 *
 * @example
 * ```typescript
 * const code = `
 * function foo() { return 1; }
 * function bar() { return 2; }
 * `;
 *
 * const fooFunc = extractFunctionDefinition(code, 'foo');
 * // Returns: "function foo() { return 1; }"
 * ```
 */
export function extractFunctionDefinition(
  code: string,
  functionName: string,
): string {
  if (!code || !functionName) {
    return '';
  }

  // Patterns to find the start of function definitions
  const name = functionName;
  const declaration = `(?:const|let|var)\\s+${name}\\s*=\\s*`;
  const patterns = [
    // function foo() { ... }
    { head: `function\\s+${name}\\s*\\(`, tail: '\\s*\\{', hasBraces: true },
    // const foo = function() { ... }
    {
      head: `${declaration}function\\s*\\(`,
      tail: '\\s*\\{',
      hasBraces: true,
    },
    // const foo = () => { ... }
    { head: `${declaration}\\(`, tail: '\\s*=>\\s*\\{', hasBraces: true },
    // const foo = () => ... (no braces)
    { head: `${declaration}\\(`, tail: '\\s*=>\\s*[^;]+;?', hasBraces: false },
  ];

  for (const { head, tail, hasBraces } of patterns) {
    const match = findFunction(code, head, tail);
    if (match) {
      const startIdx = match.start;

      // For arrow functions without braces, return the match directly
      if (!hasBraces) {
        return code.slice(startIdx, match.end).trim();
      }

      // For functions with braces, extract the full body using brace counting
      // Find the position of the opening brace
      const braceIdx = code.indexOf('{', startIdx);
      if (braceIdx === -1) continue;

      let idx = braceIdx;
      let depth = 0;
      let endIdx = -1;

      // Count braces to find the matching closing brace
      while (idx < code.length) {
        const char = code[idx];

        if (char === '{') {
          depth++;
        } else if (char === '}') {
          depth--;
          if (depth === 0) {
            endIdx = idx;
            break;
          }
        }
        idx++;
      }

      // If we found the matching closing brace, extract the full function
      if (endIdx !== -1) {
        return code.slice(startIdx, endIdx + 1).trim();
      }
    }
  }

  return '';
}
