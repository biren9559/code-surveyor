<p align="center"><img src="public/icon.svg" width="72" height="72" alt=""></p>

<h1 align="center">Code Surveyor</h1>

<p align="center">
  Claude reads your whole codebase, a second reviewer tries to disprove every finding,<br>
  and what is left becomes work orders that you, or any coding agent, can carry out.
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-00687a" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/node-24%2B-00687a" alt="Node.js 24 or newer">
  <img src="https://img.shields.io/badge/runtime_dependencies-none-00687a" alt="No runtime dependencies">
  <img src="https://img.shields.io/badge/runs-on_your_computer-00687a" alt="Runs on your computer">
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> |
  <a href="#how-to-use-it">How to use it</a> |
  <a href="#features">Features</a> |
  <a href="#how-it-works">How it works</a> |
  <a href="#for-agents-and-pipelines">API</a> |
  <a href="#cost">Cost</a> |
  <a href="#safety">Safety</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/overview-dark.png">
  <img src="docs/overview.png" alt="The overview of a reviewed project: the four stages of the review, and a map of the code where each folder is a tile, colored by the number of findings">
</picture>

*Code Surveyor reviewing its own source. The defects it found here were fixed before the first release; the rest are ideas for what to build next.*

## Why it exists

Most review tools look at the latest change. The problems that have been in a codebase for years are in the files nobody has touched since, and nobody has the time to read them all again.

Asking an AI to "review this repository" doesn't solve that. It reads a few files, sounds sure of itself, and mixes real defects with things that aren't true. Hand such a list to a coding agent, and the wrong findings become wrong code.

Code Surveyor is built around those two problems:

- **It covers the whole codebase, and shows you what it covered.** You see which files the reviewers really opened, and which were left out and why.
- **Every finding has to survive a check.** The quoted code must exist, and a second reviewer, who did not write the finding, tries to disprove it.

The result is a list you can act on: each entry is a complete work order for a person or a coding agent.

## Quick start

You need:

- [Node.js](https://nodejs.org) 24 or newer, and git
- [Claude Code](https://code.claude.com/docs), signed in (run `claude` once in a terminal)

```
git clone https://github.com/biren9559/code-surveyor.git
cd code-surveyor
npm start
```

Open http://localhost:4700. There is nothing to install or build first.

## How to use it

### 1. Create a project

Paste a GitHub or GitLab link, or the path of a folder on your computer. A link is downloaded as a separate copy. A folder is reviewed as it is now, including changes you have not committed.

### 2. Start a review

Choose what to look for, which Claude model does the work, how thorough it should be, and the most it may spend. Findings appear while the review is still running, and you can stop it at any time and keep what it has found.

![The dialog that starts a review, with six kinds of findings to choose from, the model, the thoroughness, and a spending limit](docs/start-review.png)

### 3. Read the findings

The overview shows what to fix first and where in the code the findings are. Each finding explains the problem, why it matters, and the lines of code it is about. Approve it, dismiss it, or mark it as done.

![A finding with its explanation and the lines of code it is about, next to the list of all findings](docs/finding.png)

### 4. Hand over the work order

Below the explanation is the work order: what to do step by step, the files to change, how to tell that it is done, which tests to add, and what could go wrong. If the second reviewer corrected something, that is there too. **Copy work order** puts all of it on the clipboard, ready to paste into a coding agent.

![A work order with its steps, a correction from the second reviewer, and the files to change](docs/work-order.png)

### 5. Export, or connect your own tools

Download all work orders as JSON, JSON Lines, or Markdown, or let a script fetch them [through the API](#for-agents-and-pipelines).

![The export page, with the choice of work orders, the file format, and commands for scripts](docs/export.png)

### Fixes for issues you already have

On the **Issues** page, import open issues from GitHub or GitLab, or type one in. Select the ones you care about, and Claude looks for the cause in the code and writes the fix as a work order.

## Features

- **Whole-codebase reviews.** Large repositories are split into parts that one reviewer can read in full.
- **A map of the code.** Each folder is a tile: its size is the amount of code, its color the number of findings. Flags mark urgent ones, and stripes mark code nobody has opened.
- **Two checks for every finding,** so fewer false alarms reach you.
- **Complete work orders** with the problem, the real lines of code, steps, files to change, acceptance criteria, tests, and risks.
- **Suggested fixes for issues** from GitHub, GitLab, or your own list.
- **Exports and a local API** for coding agents, scripts, and pipelines.
- **A spending limit for each review.**
- **Private repositories and self-hosted servers,** for both GitHub and GitLab.
- **Light and dark,** on a large screen or a phone-sized window.

| It looks for | For example |
|---|---|
| Defects | wrong logic, edge cases, error handling, races, data integrity |
| Security and robustness | injection, access control, exposed secrets, timeouts and recovery |
| Performance and resources | slow algorithms, repeated queries, leaks, caching |
| Refactoring and compatibility | duplication, complexity, deprecated APIs, platform and version problems |
| Build and toolchain | build setup, dependencies, CI, tests, developer setup |
| Feature ideas | extensions the code already leans toward |

To change the categories, edit `src/categories.ts`. The prompts, filters, and exports follow from it.

## How it works

```mermaid
flowchart TD
  A[Collect the code and learn how it is built] --> B[Review it part by part]
  B --> C{Does the quoted code exist?}
  C -- yes --> D{Can a second reviewer disprove it?}
  D -- no --> E[Confirmed work order]
  D -- not sure --> F[Needs a decision]
  D -- yes --> G[Disproved]
  C -- no --> G
```

A wrong finding becomes a wrong code change once an agent acts on it, so each one passes two checks:

1. **The code must exist.** The app looks up every quote in the real file and corrects its line numbers. A finding that points at a file or line that isn't there counts as disproved. If only the quote doesn't match, the second reviewer is warned.
2. **A second reviewer tries to disprove it,** by reading the code again without having written the finding.

Only confirmed findings are exported by default. The others stay visible under "Needs a decision" and "Disproved". This lowers the number of false alarms; it does not remove them, and no review finds everything.

## For agents and pipelines

While the app is running:

```
GET   /api/projects                                   projects and their ids
GET   /api/projects/1/packages                        confirmed work orders, most urgent first
GET   /api/projects/1/packages?which=approved         only those a person approved
GET   /api/projects/1/packages?category=security,defect
GET   /api/projects/1/packages?format=jsonl           json (default), jsonl, or md
GET   /api/findings/12/package                        one work order
PATCH /api/findings/12   {"status": "done"}           open, approved, dismissed, or done
POST  /api/projects/1/runs   {"categories": ["defect", "security"], "budgetUsd": 10}
```

Each work order has separate fields, and a `prompt` with all of it in Markdown, ready to give to an agent. This is the one in the pictures, shortened:

```json
{
  "format": "fix-package/1",
  "id": "FIX-3",
  "title": "An unfinished or ungrounded result in a later review overwrites an already confirmed finding",
  "category": "defect",
  "priority": "high",
  "effort": "small",
  "check": { "verdict": "confirmed", "reason": "..." },
  "repository": { "name": "codesurveyor", "branch": "main", "commit": "2873708...", "testCommand": "npm test" },
  "evidence": [{ "file": "src/review/run.ts", "startLine": 314, "endLine": 316, "code": "..." }],
  "steps": ["In src/review/run.ts, let save() know whether the verdict came from the second reviewer ..."],
  "filesToChange": [{ "path": "src/review/run.ts", "change": "..." }],
  "acceptanceCriteria": ["A confirmed finding stays confirmed, with its evidence and correction, after a later run ..."],
  "tests": ["..."],
  "risks": ["..."],
  "prompt": "# An unfinished or ungrounded result in a later review ..."
}
```

## Cost

Reviews run through your own Claude Code. Signed in with a Claude plan, they count against the plan's usage; with an API key, they are billed to that account. The dollar amounts in the app are API prices in both cases. The review in the pictures read about 4,900 lines with Claude Sonnet, took 3 minutes, and came to $2.25.

You set a spending limit for each review. It stops there and keeps what it found. It can end slightly over, because an agent finishes the step it is on.

The default model is Claude Opus (currently Opus 5.6). That model requires 30-day data retention, so an API organization with a zero-retention agreement can't use it without Anthropic's approval.

## Safety

- **Your code is sent to Claude** to be read. Files that usually hold secrets (`.env`, private keys, `.npmrc`, Terraform state and variables) and git's own `.git` folder are never opened, and values that look like keys are masked in work orders. A secret pasted into ordinary source code will still be read.
- **Code under review can't run anything.** Reviewers can only read and search, only inside the repository. Its hooks, filters, settings, plugins, and `CLAUDE.md` are ignored, and its text is treated as material, not instructions.
- **Nothing is changed.** The app never edits your code or posts to GitHub or GitLab.
- **This computer only.** The app has no login, so it doesn't accept connections from the network or from other websites. Other people signed in to the same computer can reach it while it runs, so don't run it on a shared one.
- **Treat work orders from other people's code with care.** They quote that code and its tickets. The second reviewer helps, but look before you let an agent act on them unattended.

## Settings

Public repositories and local folders need none. For anything else, copy `.env.example` to `.env`, fill in what you need, and restart.

| Setting | What it is for |
|---|---|
| `GITHUB_TOKEN`, `GITLAB_TOKEN` | private repositories, and a higher limit when importing issues; a read-only token is enough |
| `GITHUB_HOST`, `GITLAB_HOST` | the address of a self-hosted server |
| `CLAUDE_PATH` | where Claude Code is, if `claude` doesn't start it |
| `PORT` | where the app listens, 4700 by default |
| `DATA_DIR` | where downloaded code and results are kept, `data` by default |

A token is only sent to github.com, gitlab.com, or the one server you name.

## Development

```
npm install      # type checker only; the app itself has no dependencies
npm run dev      # restarts when a file changes
npm run typecheck
npm test         # uses a stand-in for Claude, so it is free
```

| Folder | What is in it |
|---|---|
| `src/review/` | the review itself: running it, spending limits, checking quotes |
| `src/engine/` | talking to Claude Code, and the prompts |
| `src/repo/` | reading repositories, splitting them into parts, the map |
| `src/package.ts` | building work orders |
| `public/` | the interface, in plain JavaScript without a build step |

It has been used on Windows. On macOS and Linux only the automated tests have been run, not a full review. If you try it there, or something doesn't work, please [open an issue](https://github.com/biren9559/code-surveyor/issues).

## License

[MIT](LICENSE)
