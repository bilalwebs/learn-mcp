# Step 00 Readiness Record

| Field | Value |
| --- | --- |
| Bootcamp | Build and Sell MCP Apps: The CCDV-F Bootcamp Part I (`learn-mcp`) |
| Step | Step 00: Are You Ready? Readiness Check |
| Learner GitHub fork | https://github.com/bilalwebs/learn-mcp |
| Operating system | Windows (PowerShell) |

This file has two jobs:

1. **Progress record.** The date, tool versions, seven readiness checks, final status, reflection and checklist are the Step 00 evidence for the Learn MCP Bootcamp.
2. **Study guide.** The notes after the table of contents explain every topic in simple English for revision.

## Date

- Record last updated: 2026-12-08

## Tool Versions

Recorded on 2026-12-08 by running each command in a terminal opened in the fork's folder.

| Tool | Command | Installed version |
| --- | --- | --- |
| Node.js | `node --version` | v26.14.0 |
| npm | `npm --version` | 11.21.3 |
| Git | `git --version` | 2.52.0.windows.1 |
| Wrangler | `npx wrangler --version` | 4.171.1 |

Note: the Step 00 README asks for the current Node 24 LTS, version 24.22.1 or later. Node v26.14.0 is a newer major version, not the 24 LTS line. If the MCP Inspector or a later step refuses to start, install Node 24 LTS.

- Node.js: v26.14.0
- npm: 11.21.3
- Git: 2.52.0.windows.1
- Wrangler: 4.171.1

## Seven Readiness Checks

Status key: **PASS** means the evidence was checked and meets the check's test. **FAIL** means the evidence shows the test is not complete yet. **NOT VERIFIED** means no evidence exists yet, so it is neither a pass nor a fail. Only the evidence listed was checked; update a row after you take its test.

| Check | Passed? | What I Read | Notes |
|--------|---------|-------------|-------|
| 1. Git & GitHub | FAIL (not complete yet) | Study notes section 1 in this file | Evidence: `origin` is my fork `bilalwebs/learn-mcp` and the repo is cloned locally. Missing: no `step-00-done` tag exists, so the commit, tag and push test is not finished. |
| 2. Terminal | NOT VERIFIED | Study notes section 2 in this file | Evidence: `node`, `npm`, `git` and `npx wrangler` all printed versions in the terminal. Still to do: the environment-variable test and explaining why a new window prints nothing. |
| 3. Reading TypeScript | NOT VERIFIED | Study notes section 3 in this file | No test result recorded yet. |
| 4. HTTP, JSON & APIs | NOT VERIFIED | Study notes section 4 in this file | No test result recorded yet. |
| 5. SQL Basics | NOT VERIFIED | Study notes section 5 in this file | No test result recorded yet. |
| 6. Keeping Secrets Safe | NOT VERIFIED | Study notes section 6 in this file | Evidence: `.gitignore` lists `.dev.vars` and `.dev.vars.*` and allows `.dev.vars.example`. The question-and-answer test is not recorded yet. |
| 7. Working with Claude Project | NOT VERIFIED | Study notes section 7 in this file | Evidence: `AGENTS.md` exists and `CLAUDE.md` imports it. Whether the Claude project, its instructions and a plan-before-acting thread are set up is not recorded yet. |

## Final Status

- **Status: IN PROGRESS. Not yet ready for Step 01.**
- Done: fork created, repository cloned, tool versions recorded.
- Remaining: finish the commit, tag (`step-00-done`) and push test; take and record checks 2 to 7; confirm the Claude project; write the reflection; review the file.

---

# Table of Contents

- [Step 00 Readiness Record](#step-00-readiness-record)
  - [Date](#date)
  - [Tool Versions](#tool-versions)
  - [Seven Readiness Checks](#seven-readiness-checks)
  - [Final Status](#final-status)
- [Step 00 - Readiness Check Notes](#step-00---readiness-check-notes)
  - [1. Git & GitHub](#1-git--github)
  - [2. Terminal](#2-terminal)
  - [3. Reading TypeScript](#3-reading-typescript)
  - [4. HTTP & JSON](#4-http--json)
  - [5. SQL Basics](#5-sql-basics)
  - [6. Keeping Secrets Safe](#6-keeping-secrets-safe)
  - [7. Claude Projects](#7-claude-projects)
  - [End Summary](#end-summary)
- [Reflection](#reflection)
- [Step 00 Completion Checklist](#step-00-completion-checklist)

---

# Step 00 - Readiness Check Notes

Beginner-friendly revision notes. Read top to bottom once, then use the tables and "Common mistakes" lists for quick revision.

---

## 1. Git & GitHub

### What is Git?
- Git is a tool on your computer that **remembers every version of your project**.
- Think of it as "Save game" for code. You can go back to any earlier save.
- **Why it exists:** without it, people make files like `final.js`, `final2.js`, `final-REAL.js`. Git replaces that mess with a clean history.

### What is GitHub?
- GitHub is a **website that stores your Git projects online**.
- **Why it exists:** so your code is backed up, shareable, and many people can work on the same project.

### Difference between Git and GitHub

| Git | GitHub |
| --- | --- |
| A tool on your computer | A website on the internet |
| Tracks changes | Stores and shares the tracked project |
| Works offline | Needs internet |

Simple example: Git is like Microsoft Word's "track changes". GitHub is like Google Drive where you upload the document.

### Basic workflow
```
GitHub (online copy)  --clone-->  your computer
edit files  -->  add  -->  commit  -->  push  -->  GitHub
GitHub  --pull-->  your computer (to get new changes)
```

### The five commands

- **clone** - download a project from GitHub to your computer.
  - `git clone https://github.com/you/learn-mcp.git`
- **add** - choose which changed files go into the next save.
  - `git add file.txt` (or `git add .` for everything)
  - **Why:** you may have changed 5 files but want to save only 2.
- **commit** - make a save point with a short message.
  - `git commit -m "add hello tool"`
  - **Why:** each commit is a point in history you can return to.
- **push** - upload your commits to GitHub.
  - `git push`
- **pull** - download new commits from GitHub to your computer.
  - `git pull`

### Important notes
- A commit is saved **only on your computer** until you push.
- Write clear commit messages: "fix login bug", not "stuff".
- A **fork** is your own copy of someone else's repo on GitHub. You work in your fork.
- This bootcamp uses GitHub Desktop (a visual app) for these same actions.

### Common mistakes
- Forgetting to `add` before `commit` (nothing gets saved).
- Forgetting to `push` (GitHub shows no changes).
- Committing secrets such as passwords or keys (see section 6).
- Working in the wrong folder.

---

## 2. Terminal

### What is a Terminal?
- A window where you **type commands** instead of clicking buttons.
- Also called command line, shell, PowerShell, bash or CMD.

### Why developers use it
- Faster than clicking once you know it.
- Many tools (Git, npm, Wrangler) only work from the terminal.
- You can automate tasks by writing commands in a script.

### Common commands

| Command | Meaning | Example |
| --- | --- | --- |
| `pwd` | Print working directory: "where am I?" | `pwd` |
| `ls` (Mac/Linux/PowerShell) or `dir` (Windows) | List files in this folder | `ls` |
| `cd` | Change directory (go into a folder) | `cd step-01-hello-world` |
| `cd ..` | Go up one folder | `cd ..` |
| `mkdir` | Make a new folder | `mkdir my-project` |
| `rm` | Remove (delete) a file | `rm old.txt` |
| `clear` | Clear the screen (`cls` on old Windows CMD) | `clear` |

### Running commands
- Type the command, press **Enter**.
- Example: `npm install` downloads the packages a project needs.
- Commands run in the **current folder**, so `cd` into the right folder first.

### Important notes
- Folders and files are case-sensitive on Mac/Linux.
- Use quotes around paths with spaces: `cd "My Folder"`.
- `Ctrl + C` stops a running command.

### Common mistakes
- Running a command in the wrong folder ("package.json not found").
- `rm` has **no recycle bin**. Deleted means gone. `rm -rf` deletes whole folders without asking. Be careful.
- Pasting commands you do not understand.

---

## 3. Reading TypeScript

### What is TypeScript?
- TypeScript is **JavaScript plus types**.
- A type says what kind of value something is (text, number, true/false).
- Your editor and the compiler warn you about mistakes **before** you run the code.

### Difference from JavaScript

| JavaScript | TypeScript |
| --- | --- |
| No types; errors show up when running | Types; many errors show while writing |
| Runs directly | Is checked, then run as JavaScript |
| Faster to start | Safer for bigger projects |

**Why it exists:** in JavaScript, `"5" + 1` gives `"51"` by surprise. TypeScript warns you early.

### Types
```ts
let name: string = "Ali";      // text
let age: number = 25;          // number
let isAdmin: boolean = false;  // true or false
let tags: string[] = ["a", "b"]; // list of text
```

### Variables
- `const` - cannot be reassigned (use this by default).
- `let` - can be reassigned.
- Avoid `var` (old style).
```ts
const city = "Lahore";
let count = 0;
count = count + 1;
```

### Functions
A function is a reusable block of code. Types go on the inputs and the output.
```ts
function add(a: number, b: number): number {
  return a + b;
}
add(2, 3); // 5
```
Arrow function version:
```ts
const add = (a: number, b: number): number => a + b;
```

### Interfaces
An interface describes the **shape of an object**.
```ts
interface User {
  id: number;
  name: string;
  email?: string; // ? means optional
}

const u: User = { id: 1, name: "Sara" };
```
**Why:** if you forget `name`, TypeScript tells you.

### async / await
- Some actions take time (calling a website, reading a database).
- A **Promise** means "I will give you the result later".
- `await` pauses until the result is ready. A function using `await` must be marked `async`.
```ts
async function getUser(): Promise<User> {
  const res = await fetch("https://example.com/user/1");
  return await res.json();
}
```
Real-life example: ordering food. You place the order (start), you wait (`await`), then you eat (use the result).

### Important notes
- Types exist only while coding. They disappear when the code runs.
- `any` turns off type checking. Avoid it.
- This bootcamp uses TypeScript everywhere, and Zod to check data at runtime.

### Common mistakes
- Forgetting `await` (you get a Promise instead of the value).
- Using `await` in a function that is not `async`.
- Using `any` everywhere.
- Believing types check data coming from the internet. They do not; you must validate it.

---

## 4. HTTP & JSON

### What is HTTP?
- HTTP is the **set of rules for how computers talk on the web**.
- **Why it exists:** so any browser or app can talk to any server in a standard way.

### Client and Server
- **Client** - the one who asks (browser, mobile app, Claude).
- **Server** - the one who answers (your MCP server).
- Example: a restaurant. You (client) order; the kitchen (server) replies with food.

### Request and Response
- **Request** - what the client sends: a method, a URL, headers, sometimes a body.
- **Response** - what the server sends back: a status code, headers, sometimes a body.

```
Client  ---- request ---->  Server
Client  <--- response ----  Server
```

### HTTP methods

| Method | Meaning | Example |
| --- | --- | --- |
| GET | Read data | Get the list of invoices |
| POST | Create new data | Create a new invoice |
| PUT | Replace or update data | Update invoice 7 |
| DELETE | Remove data | Delete invoice 7 |

### Status codes

| Code | Name | Simple meaning |
| --- | --- | --- |
| 200 | OK | Worked |
| 201 | Created | New thing was created |
| 400 | Bad Request | Your request is wrong (bad or missing data) |
| 401 | Unauthorized | I do not know who you are (not signed in) |
| 403 | Forbidden | I know who you are, but you are not allowed |
| 404 | Not Found | That thing does not exist |
| 500 | Internal Server Error | The server broke (not your fault) |

Memory trick: **2xx = success, 4xx = client's mistake, 5xx = server's mistake.**

### JSON
- JSON is a **text format for sending data**. It is easy for people and computers to read.
```json
{
  "id": 1,
  "name": "Acme Supplies",
  "active": true,
  "tags": ["paper", "ink"]
}
```
- Keys are in double quotes. No comments. No trailing commas.

### Request body and response body
- **Request body** - data you send (e.g. the new invoice, as JSON). Used with POST and PUT.
- **Response body** - data the server returns (e.g. the saved invoice, or an error message).
- GET requests normally have no body.

### Headers
- Headers are **extra information about the message** (like the label on a parcel).
- Examples:
  - `Content-Type: application/json` - the body is JSON.
  - `Authorization: Bearer <token>` - who I am.
  - `X-API-Key: <key>` - a custom way to send a key.

Example full request:
```
POST /invoices
Content-Type: application/json

{ "vendorId": 1, "amount": 500 }
```
Example response:
```
201 Created
Content-Type: application/json

{ "id": 10, "vendorId": 1, "amount": 500 }
```

### Important notes
- 401 vs 403 is a favourite interview question: 401 = "who are you?", 403 = "you can't do that".
- Always send `Content-Type: application/json` when sending JSON.
- MCP over HTTP is just JSON messages sent with POST requests.

### Common mistakes
- Mixing up 401 and 403.
- Sending invalid JSON (single quotes, trailing comma).
- Forgetting the `Content-Type` header.
- Returning 200 for errors.

---

## 5. SQL Basics

### Database, Table, Row, Column
- **Database** - an organised place to store data permanently.
- **Table** - one list of one kind of thing (like a spreadsheet sheet).
- **Row** - one record in a table (one vendor).
- **Column** - one property of the record (name, city).

**Why databases exist:** files and variables are lost, slow, or messy. A database stores lots of data safely and lets many people read it quickly.

### Keys
- **Primary Key (PK)** - a column that **uniquely identifies each row** (e.g. `id`). No two rows share it, and it is never empty.
- **Foreign Key (FK)** - a column that **points to the primary key of another table**. It connects tables.
  - **Why:** so you do not copy vendor details into every invoice. You store only the vendor's id.

### The example: Vendors and Invoices

A vendor is a company you buy from. An invoice is a bill from that vendor.

**vendors**

| id (PK) | name | city |
| --- | --- | --- |
| 1 | Acme Supplies | Lahore |
| 2 | Bright Paper | Karachi |
| 3 | Zen Tools | Lahore |

**invoices**

| id (PK) | vendor_id (FK) | amount | status |
| --- | --- | --- | --- |
| 10 | 1 | 500 | paid |
| 11 | 1 | 300 | unpaid |
| 12 | 2 | 200 | unpaid |

`invoices.vendor_id` points to `vendors.id`. Invoice 10 belongs to Acme Supplies. Zen Tools has no invoices yet.

### SELECT, FROM, WHERE
- `SELECT` - which columns you want.
- `FROM` - which table.
- `WHERE` - filter rows by a condition.
```sql
SELECT name, city
FROM vendors
WHERE city = 'Lahore';
```
Result: Acme Supplies, Zen Tools.

`SELECT *` means "all columns".

### ORDER BY
Sort the result.
```sql
SELECT * FROM invoices
ORDER BY amount DESC;   -- biggest first (ASC = smallest first)
```

### COUNT and GROUP BY
- `COUNT` - counts rows.
- `GROUP BY` - puts rows into groups, then applies something like COUNT to each group.
```sql
SELECT vendor_id, COUNT(*) AS invoice_count
FROM invoices
GROUP BY vendor_id;
```
Result: vendor 1 has 2 invoices, vendor 2 has 1.

### JOIN and ON
- A `JOIN` **combines rows from two tables**.
- `ON` says **how they match** (which columns are equal).

Real-life example: you have a list of **students** (with a class id) and a separate list of **classes** (with class names). A join is like lining the two lists up so each student shows the class name next to their name. The matching rule ("class id equals class id") is the `ON`.

In our example:
```sql
SELECT vendors.name, invoices.amount, invoices.status
FROM invoices
JOIN vendors ON invoices.vendor_id = vendors.id;
```
Result:

| name | amount | status |
| --- | --- | --- |
| Acme Supplies | 500 | paid |
| Acme Supplies | 300 | unpaid |
| Bright Paper | 200 | unpaid |

Zen Tools is missing because a plain (`INNER`) JOIN keeps only rows that match on both sides. A `LEFT JOIN` from vendors would also show Zen Tools, with empty invoice values.

Combine them: total unpaid amount per vendor name:
```sql
SELECT vendors.name, COUNT(*) AS unpaid_invoices
FROM invoices
JOIN vendors ON invoices.vendor_id = vendors.id
WHERE invoices.status = 'unpaid'
GROUP BY vendors.name
ORDER BY unpaid_invoices DESC;
```

### INSERT, UPDATE, DELETE
```sql
-- INSERT: add a new row
INSERT INTO vendors (name, city) VALUES ('New Co', 'Multan');

-- UPDATE: change existing rows
UPDATE invoices SET status = 'paid' WHERE id = 11;

-- DELETE: remove rows
DELETE FROM invoices WHERE id = 12;
```

### Important notes
- **Always use WHERE with UPDATE and DELETE.** Without it, you change or delete every row.
- Order written: SELECT, FROM, JOIN, WHERE, GROUP BY, ORDER BY.
- Strings use single quotes in SQL: `'Lahore'`.
- Never build SQL by gluing user text into the query (SQL injection). Use parameters.

### Common mistakes
- `UPDATE` or `DELETE` with no `WHERE`.
- Forgetting the `ON` in a JOIN (you get every combination of rows).
- Selecting a non-grouped column when using `GROUP BY`.
- Using `=` to compare with NULL (use `IS NULL`).

---

## 6. Keeping Secrets Safe

### Key terms
- **Secret** - any value that must stay private: passwords, keys, tokens, database URLs.
- **API Key** - a long password given to an app to use a service (like a hotel key card).
- **Token** - a temporary pass proving you are signed in. Often expires.
- **Environment variable** - a value stored **outside your code**, in the computer's settings, that the program reads when it runs.

### .env and process.env
- `.env` (or `.dev.vars` on Cloudflare) is a local file listing secrets:
```
AP_MCP_TOKEN=abc123
AP_HANDLE_KEY=xyz789
```
- In Node.js code you read it with `process.env`:
```ts
const token = process.env.AP_MCP_TOKEN;
```
- In a Cloudflare Worker, secrets arrive on the `env` object: `env.AP_MCP_TOKEN`.

### Why never hardcode keys
- Hardcoded means writing the key inside the code: `const key = "abc123"`.
- Anyone who sees the code sees the key.
- Changing the key means editing and redeploying code.
- **Fix:** keep the key in an environment variable and read it.

### Why never commit keys
- A commit stays in Git history forever, even if you delete the file later.
- On a public repo (like your fork) bots scan for keys within minutes.
- A leaked key can cost money or expose customer data.

### .gitignore
- A file that tells Git **which files to never track**.
```
.env
.dev.vars
node_modules/
```
- Safe pattern: commit `.dev.vars.example` with fake placeholder values, so others know what to fill in.

### Headers and X-API-Key
- Secrets are sent to servers in headers, not in the URL (URLs get logged).
- Common ways:
  - `Authorization: Bearer <token>`
  - `X-API-Key: <key>` (a custom header name; the `X-` prefix is an old convention for custom headers)

### Example names: AP_MCP_TOKEN and AP_HANDLE_KEY
These are example secret names used in AP (accounts payable, meaning vendor bills) style projects. They are not special words, just names someone chose.
- `AP_MCP_TOKEN` - a token that lets a client call the MCP server.
- `AP_HANDLE_KEY` - a key used to identify or sign something (such as a handle or ID) inside the app.
- Lesson: give each secret a clear name, one purpose each, so you can replace one without touching others.

### Local secrets vs production secrets

| Local | Production |
| --- | --- |
| Stored in `.dev.vars` or `.env` | Stored as Cloudflare Secrets |
| On your laptop only | On Cloudflare's servers |
| Set by editing the file | Set with `wrangler secret put NAME` |
| Use test or fake values | Use real values |
| Ignored by Git | Never in the repo at all |

- **Cloudflare Secrets** are encrypted values attached to your Worker. You cannot read them back from the dashboard; your code reads them at run time.
- Never reuse the same secret in local and production.

### Why secrets must be rotated after a leak
- Rotating means: **create a new key, switch your app to it, then revoke (disable) the old key.**
- Deleting the commit is **not enough**. The key may already be copied, cached or in a fork.
- Rule: if a secret was ever exposed, treat it as stolen.
- Order matters: new key first, then revoke the old one.

### Important notes
- Never paste secrets into chat prompts, screenshots or issues.
- Use the least access needed: a key that can only read is safer than one that can delete.
- Check `git status` before every commit.

### Common mistakes
- Committing `.env` or `.dev.vars`.
- Thinking "I deleted it, so it is safe".
- Putting a key in the URL.
- Using production keys while learning.
- Forgetting to add `.gitignore` before the first commit.

---

## 7. Claude Projects

### What is a Claude Project?
- A workspace in the Claude app that holds **your folder, instructions and conversations (threads)** together.
- **Why it exists:** so Claude remembers the project rules each time, instead of you repeating them in every chat.
- Each step of the bootcamp usually gets its own thread inside the project.

### AGENTS.md
- A plain text file in the repo that **tells AI agents the rules of the project**: what it is, the tech stack, coding style, and what not to do.
- Think of it as a **staff handbook** for a new employee.
- Example rules: "Use TypeScript", "Never commit or push", "Never put secrets in code".
- Different tools read different names. Claude reads `CLAUDE.md`; here `CLAUDE.md` just imports `AGENTS.md`, so both stay in sync.

### plan.md
- A file where you (or the AI) **write the plan before coding**: steps, files to change, risks.
- **Why:** reading a plan is cheaper than fixing bad code. You can approve, change or reject the plan first.
- It is a convention, not magic: the AI simply reads the file like any other.
- Many tools also have a "plan mode" with the same idea.

### Why projects are used
- Same rules every time (consistency).
- Less repeating yourself.
- Safer: you set permissions and boundaries once.
- Easier to review: work is separated by thread and by step.

### How AI agents follow instructions
- The agent **reads the instruction files into its context** (its working memory) at the start of a session.
- It then uses those words, together with your prompt, to decide what to do.
- It follows instructions **most of the time, not always**. A rule in a prompt is not a permission lock.
- So you still must:
  - Review changes before committing.
  - Limit what the agent can access (least privilege).
  - Approve risky commands by hand.

### Important notes
- Good instructions are short, specific and testable.
- Put the rules in the file, not only in your head.
- Keep AGENTS.md updated when the project changes.

### Common mistakes
- Trusting the AI blindly and committing without reading the diff.
- Giving a very vague prompt ("make it better").
- Letting the agent push code or deploy without approval.
- Pasting secrets into the chat.
- Not telling the AI which folder to work in.

---

## End Summary

### Quick revision table

| Concept | One-line Meaning |
| --- | --- |
| Git | Tool that tracks versions of your code |
| GitHub | Website that stores Git projects online |
| Fork | Your own copy of someone's repo on GitHub |
| clone | Download a repo to your computer |
| add | Pick files for the next save |
| commit | Save a snapshot with a message |
| push | Upload commits to GitHub |
| pull | Download new commits from GitHub |
| Terminal | Text window for typing commands |
| cd / ls / dir / pwd | Move folders / list files / list files (Windows) / show current folder |
| mkdir / rm / clear | Make folder / delete file / clean the screen |
| TypeScript | JavaScript with types that catch mistakes early |
| Type | The kind of value (string, number, boolean) |
| const / let | Fixed variable / changeable variable |
| Interface | The shape (fields) of an object |
| async / await | Wait for slow work without freezing |
| HTTP | Rules for web communication |
| Client / Server | The one who asks / the one who answers |
| Request / Response | Message sent / message returned |
| GET / POST / PUT / DELETE | Read / create / update / remove |
| 200 / 201 | Success / created |
| 400 | Bad request from the client |
| 401 | Not signed in |
| 403 | Signed in but not allowed |
| 404 | Not found |
| 500 | Server error |
| JSON | Text format for data using keys and values |
| Header | Extra info about a request or response |
| Body | The data part of a request or response |
| Database / Table / Row / Column | Storage / one list / one record / one property |
| Primary Key | Unique ID of a row |
| Foreign Key | Column pointing to another table's primary key |
| SELECT / FROM / WHERE | Choose columns / choose table / filter rows |
| JOIN ... ON | Combine two tables using a matching rule |
| COUNT / GROUP BY | Count rows / make groups |
| ORDER BY | Sort results |
| INSERT / UPDATE / DELETE | Add / change / remove rows |
| Secret | Private value that must not leak |
| API key / Token | Long password for an app / temporary sign-in pass |
| Environment variable | Value stored outside the code |
| .env / .dev.vars | Local file holding secrets |
| .gitignore | List of files Git must ignore |
| process.env | How Node code reads environment variables |
| X-API-Key | Custom header carrying an API key |
| Cloudflare Secret | Encrypted secret stored for a deployed Worker |
| Rotate a key | Make a new key and revoke the old one |
| Claude Project | Workspace holding folder, rules and threads |
| AGENTS.md | Rulebook the AI reads before working |
| plan.md | Written plan reviewed before coding |

### Top interview points
- Git vs GitHub, and the clone / add / commit / push / pull flow.
- 401 vs 403, and the 2xx / 4xx / 5xx families.
- Primary key vs foreign key, and INNER vs LEFT join.
- Why `UPDATE` and `DELETE` need `WHERE`.
- Why you never commit secrets, and why you rotate after a leak.
- Why `await` is needed, and what a Promise is.

---

**Step 00 Readiness Check Completed**

---

# Reflection

Write these in your own words. Do not copy them from Claude or from these notes.

## What I Learned

(Write your answer here.)

## What Was Difficult

(Write your answer here.)

## How I Solved It

(Write your answer here.)

## What I Will Learn Next

(Write your answer here.)

---

# Step 00 Completion Checklist

- [x] Forked repository
- [x] Repository cloned
- [ ] Claude Project created
- [x] Tool versions recorded
- [ ] All seven readiness checks completed
- [ ] Reflection completed
- [ ] Review completed
- [ ] Ready for Step 01
