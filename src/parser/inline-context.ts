/**
 * TiddlyWiki Parser - Inline Context
 *
 * Handles inline-level parsing following the Lezer Markdown architecture.
 */

import { Type } from "./types"
import {
  Element, elt, InlineDelimiter, DelimiterType,
  InlineParser, space, Punctuation, Ch
} from "./core"
import type { TiddlyWikiParser } from "./parser"

// Flags for delimiter sides
const Open = 1, Close = 2

/** Something that isn't closed yet, and a pattern for its end. Conditionals don't have a delimiter type. */
interface OpenPart {
  from: number
  type: DelimiterType | null
  end: string
}

/**
 * Find the end of a paragraph: an empty line, or the end of the text
 */
function paragraphEnd(text: string, from: number): number {
  const emptyLine = /\r?\n\r?\n/g
  emptyLine.lastIndex = from
  const match = emptyLine.exec(text)
  if (!match) return text.length

  // Lines with only spaces don't end a paragraph, but they aren't a part of its end either
  let end = match.index
  for (;;) {
    const lineStart = text.lastIndexOf("\n", end - 1) + 1
    if (lineStart <= from || text.slice(lineStart, end).trim() !== "") return end
    end = lineStart - (text[lineStart - 2] === "\r" ? 2 : 1)
  }
}

/**
 * InlineContext manages inline-level parsing state
 */
export class InlineContext {
  /** Collected parts (elements and delimiters) */
  parts: (Element | InlineDelimiter | null)[] = []

  /** False if more text could change the result, because the end of something is missing */
  finished = true

  // Position up to which a syntax with a missing end is finished, or -1 if no end is missing
  private missingFrom = -1

  constructor(
    readonly parser: TiddlyWikiParser,
    public text: string,
    readonly offset: number
  ) {}

  /**
   * End position of the text
   */
  get end(): number {
    return this.offset + this.text.length
  }

  /**
   * Get character code at absolute position
   */
  char(pos: number): number {
    const rel = pos - this.offset
    if (rel < 0 || rel >= this.text.length) return -1
    return this.text.charCodeAt(rel)
  }

  /**
   * Get a slice of text (absolute positions)
   */
  slice(from: number, to: number): string {
    const relFrom = Math.max(0, from - this.offset)
    const relTo = Math.min(this.text.length, to - this.offset)
    return this.text.slice(relFrom, relTo)
  }

  /**
   * Check if there's an open link (affects autolink parsing)
   */
  get hasOpenLink(): boolean {
    for (let i = this.parts.length - 1; i >= 0; i--) {
      const part = this.parts[i]
      if (part instanceof InlineDelimiter && (part.type as any).isLink) return true
    }
    return false
  }

  /**
   * Skip whitespace starting at position
   */
  skipSpace(from: number): number {
    let pos = from - this.offset
    while (pos < this.text.length && space(this.text.charCodeAt(pos))) pos++
    return pos + this.offset
  }

  /**
   * Inline parsers call this if they don't find the end of a syntax that can go on after an empty line.
   * In a paragraph they are called again with more text then.
   *
   * @param finished End of the part that doesn't depend on more text, eg: an opening tag without a closing tag
   */
  missingEnd(finished: number = 0) {
    this.missingFrom = finished
  }

  /**
   * Add an element directly
   */
  addElement(elt: Element): number {
    this.parts.push(elt)
    return elt.to
  }

  /**
   * Add a delimiter for later resolution
   */
  addDelimiter(type: DelimiterType, from: number, to: number, open: boolean, close: boolean): number {
    const side = (open ? Open : 0) | (close ? Close : 0)
    this.parts.push(new InlineDelimiter(type, from, to, side))
    return to
  }

  /**
   * Append an element or delimiter
   */
  append(elt: Element | InlineDelimiter): number {
    this.parts.push(elt)
    return elt.to
  }

  /**
   * Create an element
   */
  elt(type: number, from: number, to: number, children?: readonly Element[]): Element {
    return new Element(type, from, to, children)
  }

  /**
   * Find an opening delimiter of the given type
   */
  findOpeningDelimiter(type: DelimiterType): number | null {
    for (let i = this.parts.length - 1; i >= 0; i--) {
      const part = this.parts[i]
      if (part instanceof InlineDelimiter && part.type === type && (part.side & Open)) {
        return i
      }
    }
    return null
  }

  /**
   * Take content from parts starting at an index
   */
  takeContent(startIndex: number): readonly Element[] {
    const content: Element[] = []
    for (let i = startIndex; i < this.parts.length; i++) {
      const part = this.parts[i]
      if (part instanceof Element) content.push(part)
      else if (part instanceof InlineDelimiter) {
        // Convert delimiter to plain text element
        content.push(this.elt(Type.Text, part.from, part.to))
      }
      // null parts are skipped
    }
    // Remove taken items
    this.parts.length = startIndex
    return content
  }

  /**
   * Resolve all collected delimiters into elements
   */
  resolveDelimiters(): readonly Element[] {
    // Go through all delimiters and try to match them
    for (let i = 0; i < this.parts.length; i++) {
      const part = this.parts[i]
      if (!(part instanceof InlineDelimiter) || !(part.side & Close)) continue

      const type = part.type
      if (!type.resolve) continue

      // Look for matching opener
      let opener: number | null = null
      for (let j = i - 1; j >= 0; j--) {
        const p = this.parts[j]
        if (p instanceof InlineDelimiter && p.type === type && (p.side & Open)) {
          opener = j
          break
        }
      }

      if (opener === null) continue

      // Collect content between opener and closer
      const openDelim = this.parts[opener] as InlineDelimiter
      const content: Element[] = []

      // Add opening mark
      if (type.mark) {
        content.push(this.elt(this.getMarkType(type.mark), openDelim.from, openDelim.to))
      }

      // Add content between
      for (let j = opener + 1; j < i; j++) {
        const p = this.parts[j]
        if (p instanceof Element) content.push(p)
        else if (p instanceof InlineDelimiter) {
          // Convert unmatched delimiter to text
          content.push(this.elt(Type.Text, p.from, p.to))
        }
        this.parts[j] = null
      }

      // Add closing mark
      if (type.mark) {
        content.push(this.elt(this.getMarkType(type.mark), part.from, part.to))
      }

      // Create the resolved element
      const resolvedType = this.getResolveType(type.resolve)
      const element = this.elt(resolvedType, openDelim.from, part.to, content)

      // Replace opener with element, remove closer
      this.parts[opener] = element
      this.parts[i] = null
    }

    // Collect remaining elements
    const result: Element[] = []
    for (const part of this.parts) {
      if (part instanceof Element) result.push(part)
      else if (part instanceof InlineDelimiter) {
        // Unmatched delimiter becomes text
        result.push(this.elt(Type.Text, part.from, part.to))
      }
    }

    return result
  }

  /**
   * Get the Type for a resolve name
   */
  private getResolveType(name: string): Type {
    const typeMap: { [key: string]: Type } = {
      "Bold": Type.Bold,
      "Italic": Type.Italic,
      "Underline": Type.Underline,
      "Strikethrough": Type.Strikethrough,
      "Superscript": Type.Superscript,
      "Subscript": Type.Subscript,
      "Highlight": Type.Highlight,
      "InlineCode": Type.InlineCode,
    }
    return typeMap[name] || Type.Text
  }

  /**
   * Get the Type for a mark name
   */
  private getMarkType(name: string): Type {
    const typeMap: { [key: string]: Type } = {
      "BoldMark": Type.BoldMark,
      "ItalicMark": Type.ItalicMark,
      "UnderlineMark": Type.UnderlineMark,
      "StrikethroughMark": Type.StrikethroughMark,
      "SuperscriptMark": Type.SuperscriptMark,
      "SubscriptMark": Type.SubscriptMark,
      "HighlightMark": Type.HighlightMark,
      "InlineCodeMark": Type.InlineCodeMark,
    }
    return typeMap[name] || Type.Mark
  }

  /**
   * Find what is still open at the current position, eg: bold text
   */
  private findOpen(): OpenPart[] {
    const open: OpenPart[] = []
    for (const part of this.parts) {
      if (part instanceof InlineDelimiter) {
        // Same as in resolveDelimiters(): the closest one matches, and removes what's in between
        let i = open.length - 1
        while (i >= 0 && open[i].type !== part.type) i--
        if (i >= 0 && part.side & Close) open.length = i
        else if (part.side & Open) open.push({ from: part.from, type: part.type, end: this.slice(part.from, part.to).replace(/\W/g, "\\$&") })
      } else if (part && part.type === Type.Conditional) {
        const keyword = /^<%\s*(\w+)/.exec(this.slice(part.from, part.to))
        if (keyword && keyword[1] === "if") open.push({ from: part.from, type: null, end: "<%\\s*endif\\b" })
        else if (keyword && keyword[1] === "endif") {
          let i = open.length - 1
          while (i >= 0 && open[i].type) i--
          if (i >= 0) open.splice(i, 1)
        }
      }
    }
    return open
  }

  /**
   * Parse the text and return elements.
   *
   * For a paragraph, `whole` is the text up to the next block. The paragraph ends at the first empty line,
   * unless something is closed after it, eg: bold text or a widget. In this case, `text` grows.
   */
  parse(whole: string = this.text): readonly Element[] {
    const stops: { length: number, parts: number, open: OpenPart[] }[] = []
    let pos = this.offset

    for (;;) {
      while (pos < this.end) {
        const next = this.char(pos)
        let matched = false

        // Try each inline parser that can start with this character
        for (const parser of this.parser.inlineParsersFor(next)) {
          const count = this.parts.length
          this.missingFrom = -1
          let result = parser.parse(this, next, pos)

          if (this.missingFrom >= 0) {
            this.finished = false
            if (whole.length > this.text.length) {
              // Try again with all of the text, and take the result if it's more than before
              const text = this.text, parts = this.parts.splice(count), end = this.end
              this.text = whole
              this.missingFrom = -1
              const longer = parser.parse(this, next, pos)
              if (longer >= 0 && (this.missingFrom < 0 || this.missingFrom > end)) {
                result = longer
                this.text = whole.slice(0, paragraphEnd(whole, longer - this.offset))
              } else {
                this.parts.length = count
                this.parts.push(...parts)
                this.text = text
              }
            }
          }

          if (result >= 0) {
            pos = result
            matched = true
            break
          }
        }

        if (!matched) {
          // No parser matched, advance one character
          pos++
        }
      }

      // Bold text etc. that isn't closed yet can go on after the empty line
      const open = this.findOpen()
      if (!open.length) break
      this.finished = false
      stops.push({ length: this.text.length, parts: this.parts.length, open })
      const rest = whole.slice(this.text.length)
      if (!open.some(part => new RegExp(part.end).test(rest))) {
        // What's open here is never closed. End the paragraph where only that was open.
        const stop = stops.find(s => s.open.every(part => open.some(other => other.from === part.from)))!
        this.text = whole.slice(0, stop.length)
        this.parts.length = stop.parts
        break
      }
      this.text = whole.slice(0, paragraphEnd(whole, whole.length - rest.trimStart().length))
    }

    // Resolve delimiters and collect elements
    return this.resolveDelimiters()
  }
}

/**
 * Parse inline content
 */
export function parseInline(parser: TiddlyWikiParser, text: string, offset: number): readonly Element[] {
  const cx = new InlineContext(parser, text, offset)
  return cx.parse()
}
