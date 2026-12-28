/**
 * TiddlyWiki Parser - Block Context
 *
 * Handles block-level parsing following the Lezer Markdown architecture.
 */

import { Tree, NodeSet, NodeProp, NodeType, Input, TreeFragment, PartialParse } from "@lezer/common"
import { Type, CompositeBlockTypes } from "./types"
import {
  Line, Element, TreeElement, elt, CompositeBlock, LeafBlock,
  BlockParser, LeafBlockParser, PragmaParser, BlockResult,
  space, lineEnd, Ch
} from "./core"
import type { TiddlyWikiParser } from "./parser"

// Buffer for building parse tree
class Buffer {
  content: number[] = []
  /** Trees in the content, see TreeElement */
  trees: Tree[] = []

  write(type: number, from: number, to: number, children: number = 0) {
    this.content.push(type, from, to, 4 + children * 4)
  }

  writeElements(elts: readonly Element[], offset: number = 0) {
    for (const elt of elts) this.writeElement(elt, offset)
  }

  writeElement(elt: Element, offset: number = 0) {
    if (elt instanceof TreeElement) {
      // A size of -1 tells Tree.build() that this is the index of a tree
      this.content.push(this.trees.length, elt.from + offset, elt.to + offset, -1)
      this.trees.push(elt.tree)
      return
    }
    const startOff = this.content.length
    this.writeElements(elt.children, offset)
    this.content.push(elt.type, elt.from + offset, elt.to + offset, (this.content.length + 4 - startOff))
  }

  finish(type: number, length: number): Tree {
    return Tree.build({
      buffer: this.content,
      reused: this.trees,
      nodeSet: (this as any).nodeSet as NodeSet, // Will be set by context
      topID: type,
      length
    })
  }
}

/** What a later parse has to know before it can reuse a block */
interface BlockInfo {
  parser: TiddlyWikiParser
  /** Pragmas and other blocks can start with the same text, eg: "\\define" after a paragraph */
  pragma: boolean
  /** Distance from the block start to the line where parsing goes on */
  next: number
  /** Distance from the block start to the last character that can change the block */
  reach: number
  /** The parser saw that nothing follows, so the block can only be reused at the end of a document */
  atEnd: boolean
  /** The text after the block is parsed like the start of a document, see continueAt() */
  documentStart: boolean
  /** The block before is a paragraph, see parseBlock() */
  afterParagraph: boolean
  /** The block itself is a paragraph */
  paragraph: boolean
}

const blockInfo = new NodeProp<BlockInfo>({ perNode: true })

/** Find the reusable block that starts at pos. It can be nested, eg: a paragraph in a widget. */
function findBlock(tree: Tree, pos: number, parser: TiddlyWikiParser): Tree | null {
  for (let i = 0; i < tree.children.length; i++) {
    const child = tree.children[i], start = tree.positions[i]
    if (start > pos) return null
    if (!(child instanceof Tree)) continue
    if (start === pos && child.prop(blockInfo)?.parser === parser) return child
    if (pos < start + child.length) return findBlock(child, pos - start, parser)
  }
  return null
}

/**
 * Group the children of long lists, tables etc., same as it's done for the blocks of a document.
 * Without groups it takes CodeMirror very long to go through a node with thousands of children.
 */
function balanceNodes(children: Tree["children"]) {
  const nodes = children as Tree["children"][number][]
  nodes.forEach((node, i) => {
    // The nested blocks don't have a type, and they are balanced already
    if (!(node instanceof Tree) || node.type === NodeType.none) return
    balanceNodes(node.children)
    nodes[i] = node.balance()
  })
}

/** Input that remembers how far the parser looked, because an edit up to there can change the current block */
class TrackedInput implements Input {
  reach = 0

  constructor(private readonly input: Input, private readonly end: number) {}

  /** Record a look at the text before pos; at the end of the document the parser also sees that nothing follows */
  look(pos: number) {
    this.reach = Math.max(this.reach, pos >= this.end ? this.end + 1 : pos)
  }

  get length(): number {
    this.look(this.end)
    return this.input.length
  }

  get lineChunks(): boolean { return this.input.lineChunks }

  /** A chunk can be the whole document, so the caller has to call look() for the part it used */
  chunk(from: number): string { return this.input.chunk(from) }

  read(from: number, to: number): string {
    this.look(to)
    return this.input.read(from, to)
  }
}

/**
 * BlockContext manages block-level parsing state
 */
export class BlockContext implements PartialParse {
  private buf = new Buffer()
  private stack: CompositeBlock[] = []
  private _line!: Line
  private _atEnd = false
  private dontInject = new Set<Tree>()

  // Fragment parsing (for incremental updates)
  private fragments: readonly TreeFragment[]
  private fragmentIndex = 0
  private to: number
  readonly input: TrackedInput

  // Position of a nested document in the outer document, which the fragments belong to
  documentOffset = 0

  // Pragmas are allowed at the current position
  private documentStart = true

  // The last block was a paragraph
  private afterParagraph = false

  // Text without other blocks, see proseEnd()
  private prose = { from: 0, to: 0, reach: 0 }

  // Start of the elements in the buffer
  private bufferStart = 0

  // Finished parts of the document, with positions relative to its start
  private blocks: Tree[] = []
  private blockPositions: number[] = []

  lineStart: number = 0
  private lineEnd: number = 0

  stoppedAt: number | null = null

  // Track macro/procedure/function parameters for __param__ validation
  private _macroParams: Set<string> | null = null

  /** Set the current macro parameters (for __param__ validation) */
  setMacroParams(params: string[] | null) {
    this._macroParams = params ? new Set(params) : null
  }

  /** Check if a name is a valid macro parameter */
  isValidMacroParam(name: string): boolean {
    return this._macroParams !== null && this._macroParams.has(name)
  }

  /** Check if we're inside a macro definition with parameters */
  get hasMacroParams(): boolean {
    return this._macroParams !== null
  }

  /** Whether we've reached the end of the document */
  get atEnd(): boolean { return this._atEnd }

  /**
   * Save the current parsing position for potential restore
   */
  savePosition(): { lineStart: number, lineEnd: number, lineText: string, atEnd: boolean } {
    return {
      lineStart: this.lineStart,
      lineEnd: this.lineEnd,
      lineText: this._line.text,
      atEnd: this._atEnd
    }
  }

  /**
   * Restore a previously saved parsing position
   */
  restorePosition(saved: { lineStart: number, lineEnd: number, lineText: string, atEnd: boolean }) {
    this.lineStart = saved.lineStart
    this.lineEnd = saved.lineEnd
    this._line.reset(saved.lineText)
    this._atEnd = saved.atEnd
  }

  constructor(
    readonly parser: TiddlyWikiParser,
    input: Input,
    fragments: readonly TreeFragment[],
    readonly ranges: readonly { from: number, to: number }[]
  ) {
    this.to = ranges[ranges.length - 1].to
    this.input = new TrackedInput(input, this.to)
    // Old positions can't be mapped across the gaps between several ranges
    this.fragments = ranges.length === 1 ? fragments : []
    ;(this.buf as any).nodeSet = parser.nodeSet

    // Initialize the document composite block
    const rootBlock = CompositeBlock.create(Type.Document, 0, ranges[0].from, 0, 0)
    this.stack.push(rootBlock)

    this._line = new Line()
    this.lineStart = ranges[0].from
    this.lineEnd = this.lineStart

    this.moveToNextLine()
  }

  get line(): Line { return this._line }

  get parsers(): readonly BlockParser[] {
    return this.parser.blockParsers
  }

  get pragmaParsers(): readonly PragmaParser[] {
    return this.parser.pragmaParsers
  }

  /**
   * The current block context
   */
  get block(): CompositeBlock {
    return this.stack[this.stack.length - 1]
  }

  /**
   * Get the end position of the previous line's content (excluding newline)
   * For the last line without trailing newline, returns the document end
   */
  prevLineEnd(): number {
    if (this.lineStart <= 0) return 0
    // If we're at the document end (atEnd is true), lineStart is the doc end
    // In this case, return lineStart (not lineStart - 1) since there's no newline to skip
    if (this.atEnd && this.lineStart === this.to) {
      return this.lineStart
    }
    // Step back over the line terminator. lineStart-1 is the \n; if preceded by
    // a \r (CRLF), step back once more so the \r is excluded from line content.
    let end = this.lineStart - 1
    if (end > 0 && this.input.read(end - 1, end).charCodeAt(0) === Ch.CarriageReturn) {
      end--
    }
    return end
  }

  /**
   * Position where the next line begins, i.e. the end of the current line
   * including its terminator. Terminator-aware (correct for both LF and CRLF),
   * so prefer this over `lineStart + line.text.length + 1` when computing the
   * start of multi-line block content.
   */
  get nextLineStart(): number {
    return this.lineEnd
  }

  /**
   * Move to the next line
   */
  nextLine(): boolean {
    this.lineStart = this.lineEnd
    if (this.lineStart >= this.to) {
      this.input.look(this.to)
      this._atEnd = true
      return false
    }
    this.lineEnd = this.findLineEnd()
    this._line.reset(this.readLineText())
    return true
  }

  /**
   * Skip to a specific position in the document
   * Used when sibling content has been parsed recursively and we need to skip past it
   */
  skipToPosition(pos: number): boolean {
    if (pos >= this.to) {
      this.input.look(this.to)
      this.lineStart = this.to
      this.lineEnd = this.to
      this._atEnd = true
      this._line.reset("")
      return false
    }
    // Find the line containing this position
    this.lineStart = pos
    this.lineEnd = this.findLineEnd(pos)
    this._line.reset(this.readLineText())
    return true
  }

  /**
   * Go on after a tag in the middle of a line, as if the rest of the text was a document of its own.
   * A block parser has to return null after that. Parsing the rest recursively isn't possible,
   * because a line with a few hundred tags would overflow the stack.
   */
  continueAt(pos: number) {
    this.skipToPosition(pos)
    this.documentStart = true
    this.afterParagraph = false
  }

  /**
   * Peek at the next line without consuming it (without trailing newline)
   */
  peekLine(): string | null {
    const start = this.lineEnd
    if (start >= this.to) {
      this.input.look(this.to)
      return null
    }
    let end = this.findLineEnd(start)
    // Strip trailing newline
    if (end > start) {
      const lastChar = this.input.read(end - 1, end).charCodeAt(0)
      if (lastChar === Ch.Newline) {
        end--
        if (end > start && this.input.read(end - 1, end).charCodeAt(0) === Ch.CarriageReturn) {
          end--
        }
      }
    }
    return this.input.read(start, end)
  }

  /**
   * Find the end of the line starting at pos (position after the newline)
   * lineEnd points to after the newline, but line.text excludes the newline
   */
  private findLineEnd(pos: number = this.lineEnd): number {
    const end = this.scanLineEnd(pos)
    this.input.look(end)
    return end
  }

  private scanLineEnd(pos: number): number {
    let end = pos
    while (end < this.to) {
      // Reading one character at a time is slow on an editor document
      const chunk = this.input.chunk(end)
      if (!chunk) return this.to
      for (let i = 0; i < chunk.length && end < this.to; i++) {
        const ch = chunk.charCodeAt(i)
        end++
        if (ch === Ch.Newline) return end  // Return position after newline
        if (ch === Ch.CarriageReturn) {
          if (end < this.to && this.input.read(end, end + 1).charCodeAt(0) === Ch.Newline) end++
          return end
        }
      }
    }
    return end
  }

  /**
   * Read line text without the trailing newline
   */
  private readLineText(): string {
    let end = this.lineEnd
    // Strip trailing newline
    if (end > this.lineStart) {
      const lastChar = this.input.read(end - 1, end).charCodeAt(0)
      if (lastChar === Ch.Newline) {
        end--
        if (end > this.lineStart && this.input.read(end - 1, end).charCodeAt(0) === Ch.CarriageReturn) {
          end--
        }
      }
    }
    return this.input.read(this.lineStart, end)
  }

  /**
   * Move to the next line for parsing
   */
  private moveToNextLine() {
    if (!this.nextLine()) {
      this._line.reset("")
    }
  }

  /**
   * Start a new composite block context
   */
  startContext(type: number, start: number, value: number = 0) {
    const block = CompositeBlock.create(type, value, start, this.block.hash, start)
    this.stack.push(block)
    this.addNode(type, start)
  }

  /**
   * Start a composite block without immediately adding it
   */
  startComposite(type: number, start: number, value: number = 0) {
    const block = CompositeBlock.create(type, value, start, this.block.hash, start)
    this.stack.push(block)
  }

  /**
   * Add an element to the buffer
   */
  addElement(elt: Element) {
    if (!this.buf.content.length) this.bufferStart = elt.from
    this.buf.writeElement(elt, -this.block.from)
  }

  /**
   * Add a node to the current composite block
   */
  addNode(block: Type | Tree, from: number, to?: number) {
    if (typeof block === "number") {
      this.buf.write(block, from - this.block.from, (to ?? from) - this.block.from, 0)
    } else {
      this.block.addChild(block, from - this.block.from)
    }
  }

  /**
   * Add an element for a leaf block
   */
  addLeafElement(leaf: LeafBlock, elt: Element) {
    this.addElement(this.elt(elt.type, elt.from, elt.to, [
      ...leaf.marks.map(m => this.elt(m.type, m.from, m.to)),
      ...elt.children
    ]))
  }

  /**
   * Finish the current composite block context
   */
  finishContext() {
    const cx = this.stack.pop()!
    const tree = cx.toTree(this.parser.nodeSet)
    if (!this.dontInject.has(tree)) {
      this.block.addChild(tree, cx.from - this.block.from)
    }
  }

  /**
   * Create an element
   */
  elt(type: number, from: number, to: number, children?: readonly Element[]): Element {
    return new Element(type, from, to, children)
  }

  /**
   * Main parsing loop - called to advance parsing
   */
  advance(): Tree | null {
    if (this.stoppedAt !== null && this.lineStart > this.stoppedAt) {
      return this.finishDocument()
    }

    // Parse blocks until we run out of input
    while (!this.atEnd) {
      if (this.documentStart) {
        this.documentStart = false
        this.parsePragmas()
      } else if (this._line.text.trim() === "") this.nextLine()
      else if (!this.reuseBlock(false)) this.recordBlock(false, () => this.parseBlock())
    }

    return this.finishDocument()
  }

  /**
   * Take over the block at the current line from the old tree, if no edit can have changed it
   */
  private reuseBlock(pragma: boolean): boolean {
    const pos = this.documentOffset + this.lineStart, to = this.documentOffset + this.to
    while (this.fragmentIndex < this.fragments.length && this.fragments[this.fragmentIndex].to <= pos) this.fragmentIndex++
    const fragment = this.fragments[this.fragmentIndex]
    if (!fragment || fragment.from > pos) return false

    const block = findBlock(fragment.tree, pos + fragment.offset, this.parser)
    const info = block?.prop(blockInfo)
    if (!block || !info || info.pragma !== pragma || info.afterParagraph !== this.afterParagraph) return false

    // The block has to see the end of the document if, and only if, it's at the end now
    const reach = pos + info.reach
    if (reach > fragment.to || (info.atEnd ? reach !== to : reach >= to)) return false

    this.finishElements()
    this.blocks.push(block)
    this.blockPositions.push(this.lineStart - this.ranges[0].from)
    this.skipToPosition(this.lineStart + info.next)
    this.documentStart = info.documentStart
    this.afterParagraph = info.paragraph
    return true
  }

  /**
   * Parse one block and store its nodes as a subtree that a later parse can reuse
   */
  private recordBlock(pragma: boolean, parse: () => void) {
    this.finishElements()
    const start = this.lineStart, afterParagraph = this.afterParagraph
    this.input.reach = 0
    this.input.look(this.lineEnd)
    parse()
    // The current line has been read already, so a later parse can skip it as well if it's blank
    const next = this.atEnd || this._line.text.trim() !== "" ? this.lineStart : this.lineEnd
    this.finishElements(start, {
      parser: this.parser,
      pragma,
      next: next - start,
      reach: Math.min(this.input.reach, this.to) - start,
      atEnd: this.input.reach > this.to,
      documentStart: this.documentStart,
      afterParagraph,
      paragraph: this.afterParagraph
    })
  }

  /**
   * Turn the elements in the buffer into a subtree of the document
   */
  private finishElements(start: number = this.bufferStart, info?: BlockInfo) {
    if (!this.buf.content.length) return
    const position = start - this.ranges[0].from
    const { children, positions, length } = Tree.build({
      buffer: this.buf.content,
      reused: this.buf.trees,
      nodeSet: this.parser.nodeSet,
      topID: Type.Document,
      start: position
    })
    balanceNodes(children)
    this.blocks.push(new Tree(NodeType.none, children, positions, Math.max(length, info ? info.next : 0), info && [[blockInfo, info]]))
    this.blockPositions.push(position)
    this.buf.content = []
    this.buf.trees = []
  }

  /**
   * Parse pragmas at document start
   *
   * Pragmas are only valid at the very top of the document (or within another
   * pragma's body). Once we encounter non-pragma content, no more pragmas.
   *
   * HTML comments (<!-- -->) are allowed before and between pragmas - they
   * don't count as "content" that ends the pragma section.
   *
   * For better editor UX, we're forgiving about malformed pragma bodies:
   * - After parsing at least one pragma, if orphan content appears but more
   *   pragmas follow, we skip the orphan lines and continue
   * - This handles cases like `\define foo() <<` where the body is malformed
   *   but subsequent \procedure/\function lines should still be recognized
   * - However, if no pragma has been parsed yet, any non-pragma content
   *   immediately ends the pragma section (no forgiving behavior)
   */
  private parsePragmas() {
    // Track whether we've parsed at least one pragma
    // Only be "forgiving" about orphan content AFTER parsing a pragma
    let parsedAnyPragma = false

    while (!this.atEnd) {
      // Skip whitespace lines
      const lineText = this._line.text
      const trimmed = lineText.trim()
      if (trimmed === "") {
        this.nextLine()
        continue
      }

      // Handle HTML comments - they don't count as content that ends pragma section
      if (trimmed.startsWith("<!--")) {
        const commentStart = this.lineStart
        const commentChildren: Element[] = []

        // Check for --> on this line (single-line comment)
        const endIdx = lineText.indexOf("-->")
        if (endIdx !== -1) {
          // Single-line comment
          const afterComment = lineText.slice(endIdx + 3)
          const commentEndPos = commentStart + endIdx + 3
          commentChildren.push(elt(Type.CommentMarker, commentStart, commentStart + 4))
          commentChildren.push(elt(Type.CommentMarker, commentEndPos - 3, commentEndPos))
          this.addElement(elt(Type.CommentBlock, commentStart, commentEndPos, commentChildren))

          if (afterComment.trim()) {
            // Content after comment - parse it as a paragraph and end pragma section
            const inlineElements = this.parser.parseInline(afterComment, commentEndPos)
            const paragraphElt = this.elt(Type.Paragraph, commentEndPos, commentEndPos + afterComment.length, inlineElements as Element[])
            this.addElement(paragraphElt)
            this.nextLine()
            break
          }
          this.nextLine()
          continue
        }

        // Multi-line comment - consume lines until we find -->
        let foundEnd = false
        let hasContentAfter = false
        while (this.nextLine()) {
          const currentLine = this._line.text
          const closeIdx = currentLine.indexOf('-->')
          if (closeIdx !== -1) {
            // Check if there's content after --> on the closing line
            const afterComment = currentLine.slice(closeIdx + 3)
            const commentEndPos = this.lineStart + closeIdx + 3
            this.addElement(elt(Type.CommentBlock, commentStart, commentEndPos))
            foundEnd = true
            if (afterComment.trim()) {
              // Content after comment - parse it as a paragraph and end pragma section
              const inlineElements = this.parser.parseInline(afterComment, commentEndPos)
              const paragraphElt = this.elt(Type.Paragraph, commentEndPos, commentEndPos + afterComment.length, inlineElements as Element[])
              this.addElement(paragraphElt)
              hasContentAfter = true
            }
            this.nextLine()
            break
          }
        }

        if (!foundEnd) {
          // Unclosed comment - add what we have
          this.addElement(elt(Type.CommentBlock, commentStart, this.lineStart))
        }

        // If there was content after the closing -->, end pragma section
        if (hasContentAfter) {
          break
        }
        continue
      }

      // Check if this line starts with a pragma
      if (lineText.charCodeAt(this._line.skipSpace(0)) !== Ch.Backslash) {
        // This line doesn't start with \ - it's not a pragma
        // Only be forgiving about orphan content if we've already parsed at least one pragma
        // (handles malformed pragma bodies leaking content)
        // If we haven't parsed any pragma yet, this is regular content - stop immediately
        if (parsedAnyPragma && !this.looksLikeBlockStart(trimmed) && this.hasUpcomingPragma()) {
          // Skip this orphan non-pragma line and continue looking for pragmas
          this.nextLine()
          continue
        }
        break
      }

      // Handle lone backslash (line continuation) - skip and continue pragma parsing
      if (trimmed === "\\") {
        this.nextLine()
        continue
      }

      if (this.reuseBlock(true)) {
        parsedAnyPragma = true
        continue
      }

      // Try each pragma parser
      let matched = false
      this.recordBlock(true, () => {
        for (const parser of this.pragmaParsers) {
          const result = parser.parse(this, this._line)
          if (result !== null) {
            for (const elt of result) {
              this.addElement(elt)
            }
            matched = true
            parsedAnyPragma = true
            break
          }
        }
      })

      if (!matched) {
        // Unknown \something - skip and continue if more pragmas are coming
        // Only be forgiving if we've already parsed at least one pragma
        if (parsedAnyPragma && this.hasUpcomingPragma()) {
          this.nextLine()
          continue
        }
        break
      }
    }
  }

  /**
   * Check if a line looks like the start of a valid block element
   * (not orphan content from a malformed pragma)
   */
  private looksLikeBlockStart(text: string): boolean {
    if (!text) return false
    const ch = text.charCodeAt(0)
    // Code fence ```
    if (text.startsWith("```")) return true
    // Typed block $$$
    if (text.startsWith("$$$")) return true
    // Heading !
    if (ch === Ch.Exclamation) return true
    // List items * # ; :
    if (ch === Ch.Asterisk || ch === Ch.Hash || ch === Ch.Semicolon || ch === Ch.Colon) return true
    // Block quote <<<
    if (text.startsWith("<<<")) return true
    // Horizontal rule ---
    if (/^-{3,}\s*$/.test(text)) return true
    // Table |
    if (ch === Ch.Pipe) return true
    // HTML/Widget <
    if (ch === Ch.LessThan) return true
    // Transclusion {{
    if (text.startsWith("{{")) return true
    // Macro call <<
    if (text.startsWith("<<")) return true
    // Conditional <%
    if (text.startsWith("<%")) return true
    return false
  }

  /**
   * Check if there's a pragma line anywhere in the remaining document
   * Used to be forgiving about malformed pragma bodies
   */
  private hasUpcomingPragma(): boolean {
    const savedPos = this.savePosition()
    let foundPragma = false

    while (this.nextLine()) {
      const text = this._line.text.trim()
      if (text === "") continue  // Skip blank lines

      // Skip over code blocks - don't look for pragmas inside them
      if (text.startsWith("```")) {
        // Found a code fence, skip until closing fence
        while (this.nextLine()) {
          if (this._line.text.trim().startsWith("```")) break
        }
        continue
      }
      if (text.startsWith("$$$")) {
        // Found a typed block, skip until closing marker
        while (this.nextLine()) {
          if (this._line.text.trim().startsWith("$$$")) break
        }
        continue
      }

      // Check if this line starts with backslash (potential pragma)
      if (text.charCodeAt(0) === Ch.Backslash) {
        foundPragma = true
        break
      }
      // Continue looking through non-pragma lines
    }

    this.restorePosition(savedPos)
    return foundPragma
  }

  /**
   * Parse a single block
   */
  private parseBlock() {
    // Skip empty lines
    const lineText = this._line.text
    if (lineText.trim() === "") {
      this.nextLine()
      return
    }

    // Not everything that starts a block at the start of a document does so after a paragraph
    if (this.afterParagraph && !this.isBlockStarter(this._line.textAfterIndent, this._line.skipNext, this._line.skipPos > 0)) {
      this.parseParagraph()
      return
    }
    this.afterParagraph = false

    // Try each block parser
    for (const parser of this.parsers) {
      const result = parser.parse(this, this._line)
      if (result !== false) {
        if (result === true) {
          // Leaf block consumed, move to next line
          this.nextLine()
        }
        // null means that the parser has already moved to the next position
        return
      }
    }

    // Default: parse as paragraph
    this.parseParagraph()
  }

  /**
   * Parse a paragraph (default fallback)
   *
   * In TiddlyWiki, block elements (headings, lists, tables, etc.) are only
   * recognized as separate blocks when preceded by a blank line. Without a
   * blank line, they become part of the paragraph content.
   *
   * Example: "text\n!heading" → single paragraph
   *          "text\n\n!heading" → paragraph + heading
   *
   * A paragraph ends at the first empty line, unless something is closed after it, eg: bold text or a widget.
   */
  private parseParagraph() {
    const start = this.lineStart
    const textEnd = this.skipText(start, false, true)

    // Read the source directly so real line terminators (\n or \r\n) are
    // preserved; joining the lines with "\n" would drift inline offsets on CRLF docs
    const { elements, to } = this.parser.parseParagraph(
      this.input.read(start, textEnd),
      start,
      () => this.input.read(start, this.proseEnd(start, textEnd))
    )
    while (this.lineStart < to && this.nextLine()) {}

    this.addElement(this.elt(Type.Paragraph, start, to, elements))
    this.afterParagraph = true
  }

  /**
   * Skip lines up to the start of another block, or up to an empty line.
   * Block elements only start new blocks after blank lines.
   *
   * @param end End of the text before the current line
   * @param hadBlankLine Whether there is a blank line before the current line
   * @returns the end of the text, without the blank lines after it
   */
  private skipText(end: number, hadBlankLine: boolean, stopAtEmptyLine: boolean): number {
    while (!this.atEnd) {
      const line = this._line
      if (line.text.trim() === "") {
        // Same as in TiddlyWiki, a line with only spaces doesn't end the paragraph
        if (stopAtEmptyLine && line.text === "") break
        hadBlankLine = true
      } else {
        // Use skipNext/textAfterIndent to allow leading whitespace before block elements
        if (hadBlankLine && this.isBlockStarter(line.textAfterIndent, line.skipNext, line.skipPos > 0)) break
        end = this.lineStart + line.text.length
        hadBlankLine = false
      }
      this.nextLine()
    }
    return end
  }

  /**
   * Find the end of the text that a paragraph can contain, if something isn't closed before the first empty line.
   * The current line has to be the one after the paragraph.
   */
  private proseEnd(start: number, textEnd: number): number {
    if (start < this.prose.from || start >= this.prose.to) {
      const savedPos = this.savePosition()
      const to = this.skipText(textEnd, true, false)
      this.prose = { from: start, to, reach: this.atEnd ? this.to : this.lineEnd }
      this.restorePosition(savedPos)
    }
    this.input.look(this.prose.reach)
    return this.prose.to
  }

  /**
   * Quick check if a line starts a block element
   * @param text - The text after leading whitespace
   * @param firstChar - The first non-whitespace character code
   * @param hasLeadingWhitespace - Whether there is leading whitespace on the line
   */
  private isBlockStarter(text: string, firstChar: number, hasLeadingWhitespace: boolean): boolean {
    // Elements that ALLOW leading whitespace
    if (firstChar === Ch.Exclamation) return true  // Heading
    if (firstChar === Ch.Asterisk || firstChar === Ch.Hash ||
        firstChar === Ch.Semicolon || firstChar === Ch.Colon ||
        firstChar === Ch.GreaterThan) return true  // List
    if (firstChar === Ch.Backtick && text.startsWith("```")) return true  // Code
    if (firstChar === Ch.Dollar && text.startsWith("$$$")) return true  // Typed block
    if (firstChar === Ch.Dash && /^-{3,}$/.test(text.trim())) return true  // HR

    if (firstChar === Ch.LessThan) {
      // Block quote: <<< - allows leading whitespace
      if (text.startsWith("<<<")) return true

      // HTML comment - allows leading whitespace
      if (text.startsWith('<!--')) {
        return !text.includes('-->')  // Block if comment doesn't close on same line
      }

      // Macro call: <<name ...>> - NO leading whitespace allowed
      if (text.startsWith("<<")) {
        if (hasLeadingWhitespace) return false
        // Check for closing >> on same line
        const closeIdx = text.indexOf(">>", 2)
        if (closeIdx === -1) return true  // No closing >> - multi-line macro block
        // Has closing >> - check if there's content after (then it's inline, not block)
        if (text.slice(closeIdx + 2).trim()) return false
        return true  // Single-line macro at start of line is block
      }

      // HTML/Widget: allows leading whitespace
      // Only treat as block if tag doesn't close on same line
      // This allows inline HTML within formatting like ~~<div>text</div>~~

      // Match opening tag (HTML or widget)
      const tagMatch = text.match(/^<(\$?[a-zA-Z][a-zA-Z0-9\-\.]*)/)
      if (!tagMatch) return false  // Not a recognizable tag pattern

      const tagName = tagMatch[1]

      // Self-closing tag: <tag ... />
      if (/\/>\s*$/.test(text)) return false

      // Check if closing tag exists on same line
      const escapedName = tagName.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&')
      const closeTagRegex = new RegExp(`</${escapedName}>`)
      if (closeTagRegex.test(text)) return false

      // Opening tag without close on same line - treat as block
      return true
    }

    // Elements that do NOT allow leading whitespace - must start at column 0
    if (hasLeadingWhitespace) return false

    if (firstChar === Ch.Pipe) return true  // Table
    if (firstChar === Ch.LeftBrace && text.startsWith("{{")) return true  // Transclusion
    if (firstChar === Ch.Backslash) return true  // Pragma

    // KaTeX block: only if KaTeXBlock parser is registered (KaTeX plugin installed)
    if (firstChar === Ch.Dollar && text.startsWith("$$") && !text.startsWith("$$$")) {
      if (this.parsers.some(p => p.name === "KaTeXBlock")) return true
    }

    return false
  }

  /**
   * Finish parsing and return the document tree
   */
  private finishDocument(): Tree {
    // Close any remaining open contexts
    while (this.stack.length > 1) {
      this.finishContext()
    }

    this.finishElements()
    return new Tree(this.parser.nodeSet.types[Type.Document], this.blocks, this.blockPositions, this.to - this.ranges[0].from).balance()
  }

  // PartialParse interface
  get parsedPos(): number {
    return this.lineStart
  }

  stopAt(pos: number) {
    this.stoppedAt = pos
  }

  /**
   * Check if content starts with a blank line (determines block vs inline mode)
   *
   * In TiddlyWiki, widget/HTML content is parsed in "block mode" only if there's
   * a blank line after the opening tag. Without a blank line, content is "inline mode"
   * where block elements like headings are not recognized.
   *
   * Example:
   * - <$list>\n! Hello → inline mode (! Hello is text, not heading)
   * - <$list>\n\n! Hello → block mode (! Hello is a heading)
   *
   * @param from Start position of content
   * @param to End position of content
   * @returns true if content starts with a blank line (block mode)
   */
  startsWithBlankLine(from: number, to: number): boolean {
    if (from >= to) return false
    const content = this.input.read(from, Math.min(from + 20, to))
    // Check for blank line: newline followed by another newline (with optional spaces/tabs between)
    return /^[\t ]*[\r\n][\t ]*[\r\n]/.test(content);
  }

  /**
   * Parse a range of content as inline elements only (no block parsing).
   * Used for inline-mode widget/HTML content where block elements should not be recognized.
   *
   * @param from Start position in the document
   * @param to End position in the document
   * @returns Array of parsed inline elements
   */
  parseInlineRange(from: number, to: number): Element[] {
    if (from >= to) return []
    const content = this.input.read(from, to)
    return this.parser.parseInline(content, from) as Element[]
  }

  /**
   * Parse widget/HTML body content, respecting block vs inline mode.
   * - If content starts with a blank line → block mode (parse as blocks)
   * - Otherwise → inline mode (parse as inline only)
   *
   * @param from Start position of content (right after opening tag's >)
   * @param to End position of content (right before closing tag)
   * @returns Array of parsed elements
   */
  parseWidgetContent(from: number, to: number): Element[] {
    if (from >= to) return []

    if (this.startsWithBlankLine(from, to)) {
      // Block mode - parse as blocks
      return this.parseContentRange(from, to, false)
    } else {
      // Inline mode - parse as inline only
      return this.parseInlineRange(from, to)
    }
  }

  /**
   * Parse a range of content as blocks and return Elements.
   * Used for recursive parsing of pragma bodies and widget content.
   *
   * This creates a fresh parse of the content range and extracts elements
   * from the resulting tree, avoiding buffer corruption issues.
   *
   * @param from Start position in the document
   * @param to End position in the document
   * @param parsePragmasFirst Whether to parse pragmas at the start of the range
   * @returns Array of parsed elements
   */
  parseContentRange(from: number, to: number, parsePragmasFirst: boolean = true): Element[] {
    if (from >= to) return []

    // Parse the content range as a fresh document
    return this.parser.parseNested(this.input.read(from, to), from, this.fragments, this.documentOffset + from)
  }
}
