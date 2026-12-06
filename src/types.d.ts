declare module "markdown-it-task-lists" {
  import type { MarkdownIt } from "markdown-it";
  export default function taskLists(md: MarkdownIt): void;
}

declare module "@vscode/markdown-it-katex" {
  import type katex from "katex";
  import type { MarkdownIt } from "markdown-it";
  const exports: { default(md: MarkdownIt, options: { katex: typeof katex; strict: boolean }): void };
  export default exports;
}
