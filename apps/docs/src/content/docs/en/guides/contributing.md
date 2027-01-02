---
title: Feedback and contributing
description: Report SuperHive bugs or feature requests safely, inspect the diagnostic report, and ask your local Agent to reproduce, fix and prepare a PR.
---

## Start in the bottom-left corner

Click the feedback icon beside your avatar or choose **Report a problem / suggest a feature** in your user menu. Select **Report a bug** or **Suggest a feature**, then enter a title and description. For a bug, expand **Steps and results (optional)** to add details. Use the magnifying glass to [search existing issues](https://github.com/wangrongding/SuperHive/issues).

When a run failed, ended with an unknown result, or is waiting to retry, you don't have to write it up yourself: **Report this problem** at the bottom of the task details, **Report a problem** in the agent's settings, and **Report a problem with this agent** in the member menu all open the same dialog with the title and description prefilled from that error. The task details also translate common errors into plain words (CLI version mismatch, command not found, Node too old, sign-in expired, quota used up, rate limited, context too long, and more) and offer the matching action: update or install that CLI, open the network proxy settings, open the runtime settings, retry with another model, or view the logs. Working through those is usually faster than filing an issue.

## Inspect diagnostics and the final report

Bug reports include available diagnostics by default, except for the optional incident summary. Feature requests start with no diagnostics selected. Each type remembers your choices while the dialog is open. Choose **View** to inspect an item. Uncheck individual items or choose **Clear all**. You can retry a failed item separately.

| Block           | Contents                                                                                                                 |
| --------------- | ------------------------------------------------------------------------------------------------------------------------ |
| This run        | Status, attempt number, time, failure category, the plain-words explanation and the raw error (when you came from a run) |
| This agent      | Runtime, model, which computer it runs on, CLI path and version, Bridge and Server versions                              |
| Agent logs      | The last 40 lines, redacted line by line (local agents only)                                                             |
| Recent failures | The last 5: time, agent, runtime, model, status and the first line of the error, only from rooms you can see             |
| Agent runtimes  | Each CLI's version, whether it runs, and the version it can be updated to                                                |
| Environment     | Version, commit, distribution, OS and browser                                                                            |

![The feedback dialog with title and description on the left, redacted Agent runtime details on the right, and options to assign an Agent or preview the report below.](/media/screens/feedback.png)

Unavailable runtime versions are marked unknown; feedback never installs tools or signs in for you. Older servers fall back to the web build version.

The optional recent incident summary is unchecked by default. It only includes source, status, count, commit and code file locations, without room messages, raw errors, dispatch history, credentials or raw logs. Common tokens (Hive's own, GitHub's, and model providers' keys), invite links, home directories, IPs and host identifiers are additionally redacted. **Inspect the final title and body yourself: automatic filtering cannot identify every secret.**

Choose **Preview final report** to inspect or copy it. The preview includes only the selected diagnostics available at that moment. To include items that finished loading later, choose **Back to editing** and preview again. Your entries are kept only while the dialog is open.

## Confirm in your own GitHub account

**Confirm on GitHub** opens a prefilled form in `wangrongding/SuperHive`. For long reports, choose **Copy report**, then **Open GitHub** and paste the full text into **Description**. If copying fails, the report is selected for you to copy manually. SuperHive holds no GitHub credentials. Your issue becomes public only when you submit it on GitHub.

## Report an incident or fix it yourself

On an incident in the left-hand **Incidents** panel, choose **Send to SuperHive** for a safe prefilled title and description, or **Let my Agent fix it** to expand the contribution controls. An external model or network failure is not necessarily a SuperHive bug; check ownership first.

Choose an online local Agent with write access in the current room and enter a dedicated contribution directory. You can link an existing SuperHive issue. The task will not create one for you. Choose **Preview task** to review the full text, then **Confirm Agent task** to send it under your name. **Everyone in the room can see the task and directory.** Visitors and remote pages cannot dispatch local contribution tasks. The Agent keeps its existing permissions.

The Agent checks that `gh` is installed and authenticated, reads `AGENTS.md` and `CONTRIBUTING.md`, then reproduces the problem, makes a focused patch and adds tests on a clean branch. It asks before overwriting or changing access. **Before push and ordinary, non-draft PR creation it must call `hive_ask_human` and wait for your approval.** It never auto-merges or asks for tokens, and explains the manual workflow if `gh` is missing. If a task receipt is uncertain, check the room instead of dispatching a duplicate.

## Development and PR conventions

Use Node.js 22.12+, pnpm 10 and Git. See [CONTRIBUTING.md](https://github.com/wangrongding/SuperHive/blob/main/CONTRIBUTING.md) for environment setup, tests, commit conventions, forks and PR creation, plus [Development and extensions](/en/reference/development/) and [Task directories](/en/guides/worktrees/). Distinguish passed, inspected and not-run checks, and include screenshots for UI changes.
