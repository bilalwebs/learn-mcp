# Tool design comparison: `note` (bad) vs `create_note` (good)

Both tools save a note. The bad one is in `src/bad-tool.example.ts`. It is never registered, so it is not in the deployed server. The good one is `create_note` in `src/tools.ts`.

| | Bad: `note` | Good: `create_note` |
| --- | --- | --- |
| Name | `note`: a noun, no action. It sounds like all four real notes tools. | `create_note`: says what it does, and the word "note" is there for tool search. |
| Title | none | "Save a new note" |
| Description | none | "Saves a new note with a title and text, and returns the saved note with its new id. It always creates a new note and cannot edit an existing one…" |
| Input | one free string, `input`. No limits, no field description. | `title` (1 to 100 characters) and `body` (1 to 10,000), each required and described with an example. |
| Annotations | none | write tool, not read-only, not destructive, not idempotent, closed-world |
| Result | `"ok"` | text summary plus structured `note` with its id and `createdAt` |
| Bad input | accepts anything, including an empty string or a megabyte of text | refuses with "title is too long (maximum 100 characters). Shorten it…" |
| Failure | raw exception text | a retry message that hides internals |

## Why the good version should be called correctly more often

1. **The model chooses from the name and description.** The good tool says in plain words what it does and what it doesn't do (it cannot edit). The bad tool gives nothing but a noun, so the model has to guess, and a user who says "list my notes" or "delete that note" gives it no reason to prefer one tool over `note`.
2. **Clients search tool names for the user's words.** Some clients, including claude.ai, load a connector's tools on demand by searching them. `create_note` and its first words ("Saves a new note…") match what people say. `note` matches almost any sentence about notes, so it is picked for the wrong jobs.
3. **Separate fields get filled in correctly.** The good schema asks for a `title` and a `body` and shows an example of each. The bad one has one string, so the model has to invent a format, and may squash a title and text together or send something else entirely.
4. **Limits fail early and clearly.** The good schema refuses a bad call with a message that says how to fix it. The bad one accepts everything, so mistakes become saved junk and nobody is told.
5. **The result lets the model carry on.** The good tool returns the new note's id, which `get_note` and `delete_note` need. After `"ok"`, the model has nothing to refer to.
6. **Annotations tell the host what is safe.** The good tool is marked as a write, and the sibling `delete_note` as destructive, so a host can ask before running them. With none, a host can only guess.

## What this comparison does not prove

This is design reasoning, not a measurement. I did not run either tool against Claude or ChatGPT. The real check comes next: ask Claude and ChatGPT realistic questions without naming any tool, and see which tool each picks (README step 2, prompt 7).
