/**
 * @license
 * Copyright 2026 The Workbarn Authors.
 * SPDX-License-Identifier: Apache-2.0
 */

import { OPENUI_FENCE, openUiSchemaLibrary } from './library';

/** When to draw and when not to (Workbarn's rules; the syntax part comes from the library). */
const WORKBARN_RULES = [
  `Write your reply as usual Markdown. Only where an interactive view clearly helps, add ONE fenced block whose info string is ${OPENUI_FENCE}; Workbarn draws it as real components.`,
  'Good uses: a choice the user must make (cards with the options and a @ToAssistant button each), tabular data worth sorting, numbers over time (Chart), a few values the user must fill in (Form), a status summary (Stats in a row).',
  'Do not use it for plain answers, prose, code, or a short list: Markdown is better there. Never put the only copy of important information in the block; say the conclusion in text too.',
  'Buttons only send a message back to you (@ToAssistant) or offer a web link (@OpenUrl); they never run anything themselves. Write @ToAssistant messages as the user would say them, in the user\u2019s language.',
  'Write labels and text in the user\u2019s language. Keep a block small: at most about 40 table rows and 6 series.',
];

const EXAMPLES = [
  `root = Stack([summary, choice])
summary = Stack([total, open], "horizontal")
total = Stat("Orders today", 128, "+12 vs yesterday", "success")
open = Stat("Waiting for reply", 7, null, "warning")
choice = Card("What next?", [Text("Pick one; I will continue from there."), actions])
actions = Buttons([Button("Merge now", @ToAssistant("Merge it now"), "primary"), Button("Wait", @ToAssistant("Keep it on hold"), "secondary")])`,
  `root = Stack([trend, detail])
trend = Chart("line", ["Mon", "Tue", "Wed"], [{name: "CPU %", values: [32, 58, 41]}], "CPU this week")
detail = Table(["Process", "Peak CPU %", "Memory MB"], [["chrome.exe", 41.5, 2310], ["workbarn.exe", 18.2, 980]])`,
  `root = Stack([form])
form = Form("leave", [Field("from", "From", "text", null, "2026-12-24", true), Field("kind", "Kind", "select", ["Annual", "Sick"])], Buttons([Button("Submit", @ToAssistant("Here is the leave request"), "primary")]))`,
];

/**
 * The OpenUI section of the memory block (full blocks only): Workbarn's rules for when to draw, then the language and
 * component reference written from the library itself, so the prompt cannot drift from what the renderer accepts.
 */
export function buildOpenUiRules(): string {
  // Not `inlineMode`: its text is about editing one dashboard across turns (send only the changed statements), while
  // every block here is a complete program drawn on its own. The preamble replaces the default one, which asks for a
  // reply made only of openui-lang.
  const reference = openUiSchemaLibrary().prompt({
    preamble: `Reference of openui-lang, the language inside a ${OPENUI_FENCE} block. Each block is a complete program of its own (write root first); the rest of the reply stays ordinary Markdown.`,
    toolCalls: false,
    bindings: false,
    examples: EXAMPLES,
  });
  return [
    'Workbarn OpenUI (interactive views in replies; the user can switch it off in Settings):',
    ...WORKBARN_RULES.map((rule) => '- ' + rule),
    '',
    reference.trim(),
  ].join('\n');
}

/** The example programs of the prompt (tests check that each one parses without errors). */
export const OPENUI_PROMPT_EXAMPLES: readonly string[] = EXAMPLES;
