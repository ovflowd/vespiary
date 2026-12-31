# Dashboard Markdown

Use Markdown in job results, chat, memories, requests, and approvals. Markdown
files in the changes of a write-back have a preview alongside the diff.

## Text and tables

Use CommonMark headings, lists, links, blockquotes, and fenced code. Tables
support left, center, and right alignment. GitHub-style task lists, strikethrough,
bare web links, footnotes, and common emoji shortcodes such as `:tada:` work too.
Check a task in the memory editor preview to update the draft.

Use a blank line for a new paragraph. Chat and comment-style surfaces also turn
a single newline into a line break. In documents, end a line with two spaces or
a backslash for an explicit break.

Start a blockquote with `[!NOTE]`, `[!TIP]`, `[!IMPORTANT]`, `[!WARNING]`, or
`[!CAUTION]` to create a callout. Put `<details>` and
`<summary>Label</summary>` on their own lines, then close the section with
`</details>` on its own line. Write inline equations with single dollar signs, or use a `math` fence for a block. Both display as plain code.

## Code and diagrams

Give a fenced code block a language for highlighting. Use **Wrap lines** or
**Copy code** from the toolbar. The highlighter covers JavaScript, TypeScript,
JSON, YAML, TOML, Bash, Python, Go, Rust, diff, SQL, HTML, CSS, and Markdown.

Set the language to `mermaid` for a flowchart, sequence, class, state, ER, gantt,
pie, git graph, or mindmap diagram. Add `accTitle` and `accDescr` in the
diagram source to describe it. The toolbar also offers source, zoom, fullscreen,
and SVG and PNG downloads. If a render fails or exceeds its budget, the
dashboard shows the source and a reason.

## Security and preview limits

The renderer converts an allow-listed Markdown tree to dashboard elements and
treats raw HTML as text. It accepts HTTP, HTTPS, mailto, and dashboard route
links. Hover over a link to see its destination. Web links open in a separate
tab with no opener or referrer. Markdown images with HTTP or HTTPS addresses
become links labeled with their alt text. The browser opens the image only
when you follow the link.

Mermaid runs in a sandboxed frame with its own CSP. Diagram directives that
override configuration are disabled. The dashboard receives SVG drawing
elements and a size from the frame and displays the result as an image.

Markdown previews use a 24,000-character initial budget and a 100,000-character
ceiling. Use **Show more** to expand a long document. The shared limits also
apply to server-side diff previews. Large parses run in a same-origin worker.

Highlighting runs in a worker too. A code block stays plain text when it has
more than 12,000 characters, nests more than 24 levels deep, or takes longer
than four seconds. Lists and quotes that nest too deep to show appear as text,
with their markers.

A preview leaves out parts of the source, for example link definitions, link
titles, footnotes that nothing refers to or that are defined again later, words
after the language of a code block, and table cells beyond the header's columns.
Read the source before you rely on a text from somebody you do not trust.

## Add a reference type

Pass `resolveReference({ kind, value })` to the shared `Markdown` component.
The hook receives issue references such as `org/repo#123`, mentions such as
`@person`, hexadecimal commit IDs, and web autolinks. Return
`{ href, label? }` for a reference your surface recognizes, or return
`undefined` to keep its normal display. The renderer applies the same link
policy to the returned destination.

New reference kinds need an explicit matcher in the shared component's
reference scanner, a `ReferenceKind` entry, and a test for matching within
prose. Keep reference resolution outside code spans and existing link labels.
