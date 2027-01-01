# @agenteca/core

TypeScript library of Agenteca: it reads AI agent packages from git repositories and deploys them into Claude Code, Codex, GitHub Copilot, Cursor, OpenCode, Antigravity, CodeBuddy, DeepSeek Harness, Gemini CLI, Junie (JetBrains), Kimi Code, Mistral Vibe, Qoder, Qwen Code, TRAE and ZCode.

It implements the **OpenAPM** format (`apm.yml`, `apm.lock.yaml`; v0.1, and the lockfile of v1.0) without depending on the `apm` tool. The `ahub` CLI, the server and the editor extensions all build on it.

> Status: 0.17.2. The API may change until 1.0; OpenAPM itself reached 1.0 in December 2026.

## What it does

| Area                                          | Module                          | Standard followed                                         |
| --------------------------------------------- | ------------------------------- | --------------------------------------------------------- |
| Manifest                                      | `manifest.ts`, `depref.ts`      | OpenAPM §4                                                |
| Lockfile and hashes                           | `lockfile.ts`, `hash.ts`        | OpenAPM §5                                                |
| Version resolution                            | `resolver.ts`, `git.ts`         | OpenAPM §7, SemVer (node-semver dialect)                  |
| Package reading                               | `package.ts`                    | OpenAPM §8.1, Agent Skills                                |
| Per-tool adapters                             | `adapters/`                     | OpenAPM target matrix, documentation of each tool         |
| Deployment and removal                        | `deploy.ts`, `merge.ts`         | —                                                         |
| What an update changes                        | `changes.ts`                    | —                                                         |
| Skills of each tool, and copies between tools | `skills.ts`                     | Documentation of each tool                                |
| Security scan                                 | `scan.ts`                       | SARIF 2.1.0                                               |
| Marketplaces and registries                   | `marketplace.ts`, `registry.ts` | Native formats of Claude Code, Codex, Copilot CLI, Cursor |
| Private spaces of companies                   | `spaces.ts`                     | API of agenteca-server                                    |
| Messages in five languages                    | `i18n.ts`, `locales/`           | —                                                         |

Conformance, requirement by requirement, is detailed in [CONFORMANCE.md](CONFORMANCE.md).

## Usage

```ts
import { applyInstall, createContext, parseDepString, prepareInstall } from '@agenteca/core';

const ctx = createContext({ cwd: process.cwd() });

// 1. Prepare: resolution, reading, scan, plan. Nothing is written.
const prepared = await prepareInstall(ctx, {
  add: [parseDepString('acme/code-review#^1.0.0')],
  targets: ['claude', 'cursor'],
  initName: 'my-project',
});
console.log(prepared.plan.files, prepared.executables, prepared.findings);

// 2. Apply, once the user has agreed.
await applyInstall(prepared);
```

`prepareInstall` also covers lockfile replay (`{ frozen: true }`), updates (`{ update: 'all' }`) and removal (`{ remove: ['code-review'] }`). `planCopy()` prepares the request that copies skills from one tool to another.

## Where files go

Project scope. In user scope, the same folders under `~` (`~/.copilot/` for Copilot, `~/.claude.json` for Claude Code's MCP servers, `~/.config/opencode/` for OpenCode, `~/.qoder/settings.json` for Qoder's MCP servers, `~/.codebuddy/.mcp.json` for CodeBuddy's, `~/.zcode/cli/config.json` and `~/.zcode/skills/` for ZCode, `~/.trae/user_rules/` for TRAE's rules, `~/.gemini/config/` for Antigravity, with its skills in `~/.agents/skills/`).

| Tool              | Agents                      | Skills               | Commands                      | Instructions                                             | Hooks                                        | MCP                                     |
| ----------------- | --------------------------- | -------------------- | ----------------------------- | -------------------------------------------------------- | -------------------------------------------- | --------------------------------------- |
| Claude Code       | `.claude/agents/*.md`       | `.claude/skills/`    | `.claude/commands/*.md`       | `.claude/rules/*.md`                                     | `.claude/settings.json`                      | `.mcp.json`                             |
| Codex             | `.codex/agents/*.toml`      | `.agents/skills/`    | converted to skills           | not deployed                                             | `.codex/hooks.json`                          | `.codex/config.toml`                    |
| Copilot           | `.github/agents/*.agent.md` | `.agents/skills/`    | `.github/prompts/*.prompt.md` | `.github/instructions/`                                  | `.github/hooks/*.json`                       | `.mcp.json` + `.vscode/mcp.json`        |
| Cursor            | `.cursor/agents/*.md`       | `.agents/skills/`    | `.cursor/commands/*.md`       | `.cursor/rules/*.mdc`                                    | `.cursor/hooks.json`                         | `.cursor/mcp.json`                      |
| OpenCode          | `.opencode/agents/*.md`     | `.agents/skills/`    | `.opencode/commands/*.md`     | `.opencode/instructions/*.md`, listed in `opencode.json` | not deployed                                 | `opencode.json` (`mcp.servers`)         |
| Antigravity       | `.agents/agents/*.md`       | `.agents/skills/`    | converted to skills           | `.agents/rules/*.md`                                     | `.agents/hooks.json`                         | `.agents/mcp_config.json`               |
| CodeBuddy         | `.codebuddy/agents/*.md`    | `.codebuddy/skills/` | `.codebuddy/commands/*.md`    | `.codebuddy/rules/*.md`                                  | `.codebuddy/settings.json`                   | `.mcp.json`                             |
| DeepSeek Harness  | converted to skills         | `.agents/skills/`    | converted to skills           | not deployed                                             | not deployed                                 | not deployed                            |
| Gemini CLI        | `.gemini/agents/*.md`       | `.agents/skills/`    | `.gemini/commands/*.toml`     | not deployed                                             | `.gemini/settings.json`                      | `.gemini/settings.json`                 |
| Junie (JetBrains) | `.junie/agents/*.md`        | `.agents/skills/`    | `.junie/commands/*.md`        | `.junie/rules/*.md` (unscoped only)                      | `~/.junie/config.json` (user scope only)     | `.junie/mcp/mcp.json`                   |
| Kimi Code         | `.kimi-code/agents/*.md`    | `.agents/skills/`    | not deployed                  | not deployed                                             | `~/.kimi-code/config.toml` (user scope only) | `.kimi-code/mcp.json`                   |
| Mistral Vibe      | `.vibe/agents/*.toml`       | `.agents/skills/`    | converted to skills           | not deployed                                             | `.vibe/hooks.toml`                           | `.vibe/config.toml` (`[[mcp_servers]]`) |
| Qoder             | `.qoder/agents/*.md`        | `.qoder/skills/`     | `.qoder/commands/*.md`        | `.qoder/rules/*.md`                                      | `.qoder/settings.json`                       | `.mcp.json`                             |
| Qwen Code         | `.qwen/agents/*.md`         | `.agents/skills/`    | `.qwen/commands/*.md`         | not deployed                                             | `.qwen/settings.json`                        | `.qwen/settings.json`                   |
| TRAE              | not deployed                | `.trae/skills/`      | `.trae/commands/*.md`         | `.trae/rules/*.md`                                       | `.trae/hooks.json`                           | `.trae/mcp.json` (project scope only)   |
| ZCode             | `.zcode/agents/*.md`        | `.agents/skills/`    | `.zcode/commands/*.md`        | not deployed                                             | `.zcode/config.json` (`hooks.events`)        | `.zcode/config.json` (`mcp.servers`)    |
| Any other         | converted to skills         | `.agents/skills/`    | converted to skills           | not deployed                                             | not deployed                                 | not deployed                            |

Paths checked against the official documentation of each tool on 10 November 2026 (OpenCode V2: 8 December 2026; the ten other tools: 19 December 2026; Junie: 20 December 2026). Claude Code, Qoder and CodeBuddy share the same entry of `.mcp.json`. For OpenCode, an existing `opencode.jsonc` is used rather than creating `opencode.json`.

## Security

An agent is text executed by a model: it is treated as code.

- **Scan before any deployment.** A critical finding (hidden Unicode, downloaded code executed) blocks the installation; overriding it is explicit (`allowUnsafe`).
- **No script is run.** The `scripts:` and `lifecycle:` fields of packages are ignored. Git is called without hooks or prompts, and symbolic links are neutralised.
- **Nothing is overwritten silently.** A file edited by hand, or present without being managed, blocks the operation until the user agrees for that file.
- **Shared configuration files** (`settings.json`, `.mcp.json`, `config.toml`…): only the entries of the package are added, then removed; the other entries and the comments stay. The section that receives an entry may be laid out again.
- **Names.** When two packages bring a skill, a command, an agent or a rule of the same name, the first one installed keeps it and that of the other becomes `<package>-<name>`, in its texts too. The lockfile records it.
- **Hashes.** The canonical hash of each package (`tree_sha256`, under `x-ahub` when the package is a folder of a larger repository) and SHA-256 per deployed file, checked on replay.
- **Paths.** Any write outside the root, or through a symbolic link, is refused.

The scan rules are listed in `src/scan.ts` (`RULES`). The scan spots known patterns; it does not prove that a package is safe.

## Languages

Messages shown to people (errors, warnings, scan findings) are written in English in the code and translated into French, Spanish, Chinese and Hindi. The language comes from `setLocale()`; `detectLocale()` reads `AHUB_LANG`, then `LC_ALL`, `LC_MESSAGES` and `LANG`. Other packages add their own messages with `registerCatalog()`.

To add or change a message:

1. write it in English, as a literal: `t('package "{0}" is not a folder', [name])`;
2. add its translation to each file of `src/locales/` (keys sorted);
3. run `npm test`: `test/i18n.test.ts` fails if a translation is missing, unused, or has different placeholders.

Error codes, JSON fields and the content of deployed files never depend on the language.

## Known limits (v0.1)

- **Hooks with scripts.** A hook whose command points to a script of the package (`${PLUGIN_ROOT}/…`, `./…`) is skipped with a warning. Only inline commands are deployed. The plan says so in plain words.
- **Workflows are for Claude Code.** The scripts of a plugin that chain its agents (`workflows/*.js`) are written in `.claude/workflows/`. No other tool has them.
- **Files named by a skill, an agent, a command or an instruction.** Those of the package are installed in `.agents/shared/`. A path is found when it starts with `./`, `../` or the root of the plugin (`${CLAUDE_PLUGIN_ROOT}/…`); a file of another package, or a path built by a script, is not.
- **Hooks are not portable.** Event names are translated through a table; an event with no equivalent is skipped with a warning. The data a hook receives differs between tools and is not adapted.
- **Copilot and hook matchers.** Copilot has no per-tool matcher: a hook with a `matcher` is not deployed there, so that it is not widened to every tool.
- **Registry MCP servers.** Only self-defined servers (`registry: false`) are deployed.
- **Agent tools.** Tool names (`tools:`) are specific to each product. They are passed as is to Claude Code and dropped for Codex, Cursor and OpenCode, with a warning in both cases.
- **OpenCode.** No hook commands (OpenCode only has plugins): hooks are reported, not deployed. A model alias such as `sonnet` is dropped (OpenCode names models `provider/model`). Instructions apply to every file: `applyTo` is not kept, with a warning.
- **Codex.** No per-file instructions (Codex only reads `AGENTS.md`); compiling `AGENTS.md` is not implemented.
- **Kimi Code.** No folder for custom commands and no per-file instructions: both are reported, not deployed. Hooks are only read from the user configuration: they are deployed with `-g` only. Variable expansion in `mcp.json` is not documented: `${…}` references are written as is, with a warning.
- **Qwen Code and ZCode.** No per-file instructions (only `QWEN.md` or `AGENTS.md`): reported, not deployed. ZCode hook timeouts are converted from seconds to milliseconds (`timeoutMs`).
- **TRAE.** Agents are created only in its interface, and user MCP servers live in its own settings: both are reported, not deployed. Project MCP servers need the "Enable Project MCP" setting. TRAE only expands `${workspaceFolder}`.
- **Gemini CLI.** No per-file instructions (only `GEMINI.md`). Commands are written in TOML, `$ARGUMENTS` becomes `{{args}}`. Hook events take Gemini's names (`BeforeTool`, `AfterTool`, `BeforeAgent`, `AfterAgent`, `PreCompress`) and timeouts are converted to milliseconds.
- **Antigravity.** Commands become skills (Antigravity replaced its workflows with skills). Tool lists of agents are dropped, with a warning: a tool name Antigravity does not know can stall a subagent. SSE MCP servers are skipped.
- **Mistral Vibe.** Commands become skills (Vibe calls a skill with `/name`); no per-file instructions (only `AGENTS.md`). An agent becomes a TOML subagent whose `instructions` hold the body of the agent. MCP headers become a static authentication (`auth.type = "static"`); SSE servers are skipped.
- **Junie (JetBrains).** Rules apply to every prompt: an instruction with `applyTo` is reported, not deployed, and unscoped ones go to `.junie/rules/`, which Junie reads with the root `AGENTS.md` (not when the project has `.junie/AGENTS.md`). In a command, `$ARGUMENTS` becomes `$prompt` with `allowPromptArgument`. Hooks are read only from the user configuration (deployed with `-g`). SSE MCP servers are skipped, and `${…}` references in `mcp.json` are written as is, with a warning. JetBrains AI Assistant itself keeps its MCP servers in the IDE settings: it is not a target.
- **DeepSeek Harness.** A developer preview that only documents its skill folders: agents and commands become skills; instructions, hooks and MCP servers are reported, not deployed. DeepSeek models also run in Claude Code, OpenCode, Qoder and CodeBuddy.
- **Any other assistant (`agent-skills`).** About fifty assistants without an adapter of their own read the shared folder of the [Agent Skills](https://agentskills.io) specification: Windsurf, Kiro, Zed, Goose, Cline, Roo Code, Kilo Code, Warp, OpenHands… One target, under its OpenAPM name, writes there: skills as they are, agents and commands turned into skills. Instructions, hooks and MCP servers are reported, not deployed: every assistant has its own place for them. The target is recognized by itself (`.kiro`, `.windsurf`…) only when no other assistant is; it is then written in `apm.yml`.
- **Model aliases.** A model alias such as `sonnet` means nothing outside Claude Code: it is dropped for every other tool, with a warning.
- **Registry dependencies** (`id:` with the name of a registry; an address is a private space), `git: parent`, project-specific primitives (`local_deployed_files`): not supported.
- **Full git mirrors.** Each repository is cloned entirely into the cache (`~/.cache/ahub`).

## Points not confirmed by the official documentation

- Claude Code does not document reading `.agents/skills/`: skills go to `.claude/skills/` for it.
- Cursor's user folder for commands (`~/.cursor/commands`) is not documented: commands are not deployed in user scope for Cursor.
- The exact fields of the `url` source of a Codex marketplace are not documented: the Codex export uses `{ source, url, ref }` by analogy with `git-subdir`.
- Reading `.claude-plugin/marketplace.json` from the Codex CLI is not confirmed.
- Qwen Code's hook timeout unit (seconds, as in Claude Code) is not stated verbatim in its documentation.
- ZCode documents `.agents/skills/` without a scope: ahub uses it in project scope only, and `~/.zcode/skills/` in user scope.
- Mistral Vibe: how the `instructions` field of an agent combines with its system prompt, and whether `match` of a hook is a regular expression, are not detailed.
- DeepSeek Harness does not state its user folders: ahub writes skills to `~/.agents/skills/` in user scope.
- The JSON form of a remote MCP server in ZCode's `config.json` is not documented: ahub writes the form of its plugin `.mcp.json` (`type`, `url`, `headers`).

## Environment variables

| Variable           | Purpose                                                                                            |
| ------------------ | -------------------------------------------------------------------------------------------------- |
| `AHUB_LANG`        | Language of the messages: `en`, `fr`, `es`, `zh`, `hi`.                                            |
| `AHUB_CACHE_DIR`   | Folder of the git cache (default: `~/.cache/ahub`).                                                |
| `AHUB_GIT_MIRRORS` | JSON object `{"host/owner/repo": "url or path"}`: replaces the clone URL (company mirrors, tests). |
| `AHUB_HOME`        | Replaces the home folder (tests).                                                                  |
| `AHUB_CONFIG`      | Path of the configuration file (default: `~/.config/ahub/config.json`).                            |
| `AHUB_USER_DIR`    | Folder of the user manifest (default: `~/.apm`).                                                   |

## Development

```bash
npm install
```

```bash
npm test
```

The tests create real git repositories in temporary folders; no network access. `git` must be installed.

## License

Apache-2.0. The OpenAPM JSON schemas in `vendor/openapm/` are © Microsoft, under Apache-2.0 (see `NOTICE`).
