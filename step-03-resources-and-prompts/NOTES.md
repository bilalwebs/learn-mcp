https://learn-mcp-step-03.bilalwebs.workers.dev/mcp

# Step 03 Notes: Resources and Prompts

> **No sign-in yet.** Anyone with the URL can read and change the notes. Use only test notes.

## Prompts vs skills

### Why MCP prompts are rarely used today

- **Still in the spec.** Prompts are part of MCP 2026-07-28 and are not deprecated, but few servers use them. The Step 03 README says MCP's maintainers describe them as having mostly fallen out of use.
- **Someone has to pick them.** A prompt only does anything when a person finds it in the client and runs it. If nobody knows it exists, it is never used.
- **Clients show them differently.** Some show prompts as slash commands or menu items, and some barely show them. The README tells us to check how each client shows them, so a prompt cannot be relied on to appear the same way in Claude and in ChatGPT. I tested this in Claude Web, in ChatGPT as a custom MCP server, and in the MCP Inspector (see "How this step was tested" below). Claude Web showed the tools but did not show the server's resources or prompts in its interface.
- **A prompt is only a template.** It returns messages and has no side effects. In this server, `summarize_notes` reads no notes itself. Its message tells the model to use `list_notes`, `get_note` and any attached `note://` resources. The real work still happens through the tools.
- **The arguments are strings only,** so a prompt can carry little structure. Here the `tag` argument is just a topic word the model matches against titles and text.

### How skills served over MCP (Step 10) differ

Skills over MCP is a Beta extension (`io.modelcontextprotocol/skills`). A skill is packaged know-how: instructions, and optional files, that teach the model how to do a job well with the server's tools. I will build one in Step 10, so this comparison comes from the Step 03 and Step 10 READMEs, not from my own testing.

| | MCP prompt (this step) | Skill over MCP (Step 10) |
| --- | --- | --- |
| **Who chooses it** | The **user**. A person picks `summarize_notes` and fills in its argument. | The **model**. It sees each skill's short metadata and loads a skill when the task needs it. |
| **When it loads** | Only when the user runs it. Its messages then go into the conversation. | Only when needed: short metadata first, and the full instructions only when the model needs them (progressive disclosure). |
| **What it carries** | A message template with string arguments | Instructions, plus optional files, for one job |
| **Approval** | None | The client checks the skill text and may ask the user to approve it, and asks again when its content changes. |
| **Per company** | The same prompt for everyone | Can be built for each signed-in company and listed only to its users |
| **Built on** | `prompts/list` and `prompts/get` | Served as `skill://` resources and read with `resources/read` |

### Why skills are better for reusable procedures across clients

- **The model loads them itself,** so a procedure gets used when it is relevant, not only when a person remembers to run it.
- **They cost little context.** Only the metadata is loaded at first. A long procedure in tool descriptions would be sent on every turn.
- **They live on the server, next to the tools.** Updating the server updates the skill for every connected client, and users install nothing.
- **They give more consistent results** than each user writing the request in their own words.
- **They can be private to a company,** because the server knows who is calling (from Step 4).

**Limit:** the extension is still Beta, and client support varies. The Step 10 README says Claude and Claude Code support it in public beta and ChatGPT has partial support. So a skill is not yet guaranteed to work in every client either, and the prompt stays useful in Step 03 to learn the primitive.

## How this step was tested

I tested the server in three places:

- **Claude Web:** the tools work. Claude Web did not show this server's resources or prompts in its interface, so I could not attach a note or run `summarize_notes` there.
- **ChatGPT, as a custom MCP server:** the tools work. I verified the resources and the prompt in the MCP Inspector instead.
- **MCP Inspector:** connected to `learn-mcp-step-03` and checked:
  - the resource template `note://{id}` ("Saved note"), with `resources/templates/list` returning OK;
  - the prompt `summarize_notes` ("Summarize my notes"), with `prompts/get` returning OK and one `user` message that tells the model to use `list_notes`, `get_note` and any attached `note://` resources;
  - the tools `create_note`, `list_notes`, `get_note` and `delete_note`, with `tools/list` returning OK.

**Why the MCP Inspector:** client support for resources and prompts varies, and the README says to check with the MCP Inspector when a client does not show them yet. So the Inspector is how I verified the resources and the prompt for this step.

**Screenshots for this step,** both from the MCP Inspector:

- `resource.PNG`: the Resources tab, showing the `note://{id}` template and `resources/templates/list` OK.
- `prompts.PNG`: the Prompts tab, showing the `summarize_notes` messages and `prompts/get` OK.

## Tool, resource or prompt? A review of every feature

The question for each feature is who should decide when it is used: the **model** (a tool), the **app or user** (a resource), or the **user** (a prompt). A second question: does it change anything? Only tools may have side effects. Resources are read-only, and prompts only return messages.

| Feature | Primitive | Why this primitive is right |
| --- | --- | --- |
| `list_notes` | Tool, read-only | The model decides to look at the notes in the middle of a task, and it chooses `limit` and `cursor`. It reads only, so it is annotated read-only. |
| `get_note` | Tool, read-only | The model fetches one note by an id it got from `list_notes`, when the task needs the text. |
| `create_note` | Tool, write | It saves data, so it has a side effect. A resource is read-only and a prompt only returns messages, so neither could do it. |
| `delete_note` | Tool, destructive | It permanently removes data. It is annotated destructive so the app can ask before running it. |
| `note://{id}` (template, `resources/list`, `resources/read`) | Resource | A note is data with a fixed address that a person attaches to a chat on purpose, such as "use this Acme note". It is read-only, and reading it returns the note's title and text. |
| `summarize_notes` | Prompt | It is a ready-made task that a person starts on purpose ("summarize my notes about acme"). It changes nothing and returns one message. The model then does the work with the tools. |
| `notifications/resources/list_changed` | None: a notification | It belongs to the resources feature. It tells listening clients that the list of notes changed after a real create or delete. It is not something the model or user calls. |

### Overlap between the tools and the resources

`list_notes` and `resources/list` show the same notes, and `get_note` and `resources/read` show the same note. This is on purpose, so the same data is reachable all three ways, as the README asks. They are not duplicates, because a different party decides:

- **Tools** let the model act on its own. That is why the `summarize_notes` prompt points the model at `list_notes` and `get_note`, not at the resources.
- **Resources** let a person choose exactly which note goes into the chat, so the model does not have to guess.

Removing either one would take away one of those choices. The cost is small, because both sides use the same functions in `src/notes.ts`.

### Errors follow the primitive

- **Tools** return `isError` results that the model reads and acts on, for example "No note with id … exists. Use list_notes …".
- **Resources** return JSON-RPC protocol errors, as the MCP spec does for a resource that cannot be read. For example, a missing note is error `-32602` with the URI in its data.

The tests check both behaviours.

### Should anything move?

- **`summarize_notes` → a skill in Step 10.** This is the one feature I would move later. A skill is loaded by the model when the task needs it, so a summary procedure gets used even when nobody remembers to run the prompt. For Step 03 it stays a prompt, because this step is about learning prompts, and the skills extension is still Beta.
- **`summarize_notes` should not become a tool.** The server has no language model of its own, so it cannot write the summary. A "summarize" tool could only return instructions, which is a prompt with the wrong person in control.
- **`get_note` should not be replaced by resources.** A resource is chosen by the app or user, so the model cannot rely on one being attached. The model still needs a tool to read a note by itself.
- **`list_notes` should not be replaced by `resources/list`, for the same reason.** There is also a second reason: the server's `resources/list` returns at most 50 notes and cannot page, because the SDK's list callback is given no cursor. `list_notes` can page through every note.
- **Nothing else should move.** `create_note` and `delete_note` have side effects, so they can only be tools.

### Possible improvements (not done, and not needed for this step)

- **Autocomplete:** add autocomplete for the `{id}` in `note://{id}`, so a person can find a note by typing.
- **Paging:** page `resources/list` if the SDK later passes a cursor to the list callback.
- **An edit tool:** add one later if users need it. Then a note's content could change, so per-resource `resources/updated` subscriptions would become useful. Today a note can only be created or deleted, so only the list changes.

## Practice questions

Practice:

1 D

2 A

3 B

4 C

5 D

6 A

7 B

8 C

9 D

10 B

## Reflection

I learned that an MCP server offers three different things, and that the real question is who decides when each one is used: the model picks tools, the app or user attaches resources, and the user picks prompts. I added the same notes as `note://{id}` resources and one `summarize_notes` prompt, next to the Step 02 tools.

The difficult part was the list-changed notification. It only reaches clients with an open `subscriptions/listen` stream on the same handler, and the test runtime would not share a stream between two requests, so I tested the notify call automatically and checked the real stream against `npm run dev` and the deployed Worker.

Next I want to learn skills over MCP in Step 10, because they look like the better way to share a reusable procedure like my summary prompt, and sign-in in Step 4, so that each user gets their own notes.
