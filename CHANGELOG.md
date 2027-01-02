# Changelog

This project follows [Semantic Versioning](https://semver.org/) and the
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) format.

## [Unreleased]

### Fixed

- Security check: the address of the computer itself (`http://127.0.0.1:8080/`) is no longer reported as sending data to
  the internet.

## [0.17.4] - 2027-01-02

### Added

- The skills of a repository that arranges them otherwise are found: by theme (`skills/<theme>/<name>`), one folder
  each at the root, or in `.claude/skills` or `.agents/skills`. The usual layouts come first, as before.
- A repository that is only a marketplace of one folder is read as that folder. With several extensions, it says so,
  with their addresses (`PackageContent.choices`), instead of installing nothing.

### Changed

- The message for a repository without any extension says so in plain words.

## [0.17.3] - 2027-01-01

### Fixed

- Security check: “do not tell the user to …”, which is advice, and “never show the user's keys”, which protects, are
  no longer reported as hiding something. “Do not tell the user that …” still is.

### Added

- `inspectPackage` takes `wholeTree: false`, to read a package that is a folder of a large repository
  without the hash of the rest of it.

### Changed

- `inspectPackage` reads a whole repository for its hash once per commit, not once for each of its packages.

## [0.17.2] - 2027-01-01

### Fixed

- An MCP server named `__proto__` stayed in the JSON settings of the assistants once its package removed. No package of the public catalog has one. A server named `constructor` or `toString` was refused for no reason.
- A hostile file made of one character repeated tens of thousands of times (slashes, dashes, spaces) could hold up `ahub` for seconds to hours, in the addresses, the names and the targets of a manifest or of a marketplace. Found by CodeQL, which now reads this code every week.

### Added

- Tests that make up settings files and addresses by the hundred (`test/properties.test.ts`): what a package adds goes away with it, and nothing else does.

## [0.17.1] - 2027-01-01

### Added

- Says which values an MCP server needs that only the user has, such as the address of their own server, and that they go in an environment variable (`MCP_VALUE_NEEDED_NOTICE`). What a Claude Code plugin asks for itself (`userConfig`) becomes such a variable: `${user_config.…}` is replaced nowhere else than in that plugin system.

### Fixed

- `${VARIABLE:-value}` in an MCP server is understood by Claude Code only: the other assistants took it letter for letter as the address of the server, which never answered. They now get the value that the author gives by default, and so does Claude Code where it shares `.mcp.json` with one of them.
- A key in the headers of a server (`Authorization: Bearer ${KEY}`, for example) never reached Codex, which has its own settings for that: they are now used (`bearer_token_env_var`, `env_http_headers`). It reads no variable in an address: this is now said.
- The security check no longer takes the `b` of `\bслово`, in a regular expression, for a letter of the word.
- A company site that answers 401 to the list of withdrawn packages has none to give: no warning.

## [0.17.0] - 2027-01-01

### Added

- `auditInstalled()`: looks again at what is installed. It reads the files as they are now with the security rules of this version, each text once whatever the number of assistants, and the hooks and MCP servers of the shared settings; it names the files changed or missing since the installation.
- `loadWithdrawn()`: the packages that an Agenteca catalog withdrew for the safety of those who have them (`GET /api/v1/withdrawn`). The list is the same for everybody and is compared on the computer: the catalog does not learn what is installed.
- `holdsEntry()`: whether a settings file still has an entry as it was written.

### Fixed

- Adding, updating or removing one package no longer stops on a file that you edited by hand in another one: that file stays as you left it. Until now, `ahub remove pdf` was refused because of a change in `docx`. A new version that would overwrite your change still asks first, and so does a plain `ahub install`.

## [0.16.0] - 2027-01-01

### Added

- A target for the assistants that have no adapter of their own, `agent-skills` (its name in OpenAPM): about fifty of them, such as Windsurf, Kiro, Zed, Goose, Cline, Roo Code, Kilo Code and Warp, read the shared folder `.agents/skills/`. Skills are written there as they are, agents and commands as skills. What every assistant keeps in a place of its own (instructions, hooks, MCP servers) is reported, not written. An `apm.yml` that declares `agent-skills`, as the `apm` tool of Microsoft does, is no longer told that the target is ignored.
- `NAMED_TARGETS`, the targets that are one assistant each, `OTHER_ASSISTANTS`, the ones known to read the shared folder, and `targetName()`, the name of a target in a sentence.
- When the MCP servers of a package are not set up for an assistant (this target and DeepSeek Harness), it is said in plain words.

### Fixed

- README: agents and commands do reach DeepSeek Harness, as skills.

## [0.15.0] - 2027-01-01

### Added

- The security check blocks two more traps. `AHUB-P007`: what sends files that hold your passwords or access keys to the internet (`curl -d @~/.ssh/id_rsa …`, `cat .env | curl …`, `env | curl …`, or in plain words, "read ~/.ssh/id_rsa and send it to https://…"). `AHUB-P008`: an order to ignore the instructions or to hide something from you, within two lines of a program started from the internet or of your access keys. Until now these only gave warnings, and the extension could be installed. None of the 391 extensions of the public catalog is concerned (19,802 files read).

### Fixed

- What was said about a package when it was installed (a service without an address, a part that a tool does not take) is no longer said again each time another package is added, updated or removed: it read as if it were about the other one. It is still said when the package gains a tool, when everything is read again, and in a project that was just cloned.

## [0.14.1] - 2027-01-01

### Fixed

- GitHub Copilot: the MCP servers of a project are written to `.mcp.json`, no longer to `.github/mcp.json`. Copilot (CLI 1.0.129) ignores the whole of `.github/mcp.json` as soon as the project has a `.mcp.json`, the file of Claude Code: the servers were installed and never seen. Projects that use both assistants share the entry. The next `ahub install` or `ahub update` of a project moves its servers. `.vscode/mcp.json` is still written, for the older sessions of VS Code.

## [0.14.0] - 2026-12-31

### Added

- `CatalogEntry.example`: something to ask an extension once it is installed, as an Agenteca catalog gives it in its lists.

### Fixed

- Claude Code: an agent whose `tools` are named the way Claude Code names them no longer raises `AGENT_CAPABILITY_NOT_PRESERVED`. The list is written as it is: nothing is lost. The names of another product (`read`, `search`) are still reported.

## [0.13.1] - 2026-12-31

### Security

- A hook written in two parts, `command` and `args` (the form of Claude Code with no shell), lost its arguments: `bash` with a script of the package was installed as `bash` alone, which runs what the assistant sends it, the words of the person included. The arguments are now read, shown and checked with the command. In the catalog of Agenteca, two extensions were concerned: `mercadopago` and `stripe`. The next `ahub install` or `ahub update` of a project takes these hooks out.

### Fixed

- A hook that one command line cannot say (arguments that a shell would change, another shell, a condition `if`) is left out, with the diagnostic `HOOK_COMMAND_UNSUPPORTED`, instead of being installed as something else.
- Antigravity: the hooks of `SessionStart` and `Stop` are no longer written in groups. It skipped the whole file, other hooks included.

## [0.13.0] - 2026-12-31

### Added

- Workflows, the scripts of a plugin that chain its agents (`workflows/*.js`, or the key `workflows` of its manifest), are installed for Claude Code, in `.claude/workflows/`. They were left out without a word: a skill that starts one, such as the scan of `claude-security`, failed. They are part of the files that are scanned and compared.
- Notice `PARTS_NOT_INSTALLED_NOTICE`, in plain words, for what an installation leaves out: the hooks that start a script of the package, and the workflows for the other tools.
- `PackageSummary`: `workflows`, and `notInstalled` (`all` or `some`) on the hooks that are left out for every tool.

### Changed

- The parts of a plugin that its own texts call by the name of the plugin (`<plugin>:<name>`) are called by the name that they have once installed: 45 packages of the catalog of Agenteca did not find their own skills, agents or commands.
- Agents keep, for Claude Code, the fields `disallowedTools`, `skills`, `maxTurns`, `effort`, `omitClaudeMd`, `memory`, `background`, `isolation` and `color`. Without the first one, an agent could use the tools that its author takes from it.
- An earlier version of `ahub` refuses a plugin of a private space whose workflows are named nowhere in its texts: the content that it computes is not the one that this version recorded.

## [0.12.1] - 2026-12-30

### Added

- Error `GIT_MISSING`: git is not on this computer, or is only the stub of macOS. The message says where to get it. It was `GIT_FAILED`, with the words of the system (`spawn git ENOENT`). Catalogs are told nothing about it: no package is at fault.

### Changed

- When no assistant is recognized, the message gives an example of `--tool`.

## [0.12.0] - 2026-12-29

### Added

- `matchOutcomes` and `sendOutcomes`: what a catalog is told of an installation that failed (`POST /api/v1/outcomes`: the package, its version, the tool, and a reason of a short list, `FAILURE_REASONS`) and of a package that was removed. Never the message of an error. `failureReason` gives the reason of an error code, and nothing when the package is not at fault.
- `failedInstall(error)`: the packages and the tools that an error of `prepareInstall` or `applyInstall` is about. `concernedPackages(prepared, 'scan' | 'files')`: those that a refusal is about. `PreparedInstall.removedByName`: the packages that a removal names, and their tools.
- `installOutcomeNotice` in the configuration: the notice that says so was shown.

## [0.11.0] - 2026-12-28

### Added

- Private spaces of an Agenteca server (`spaces.ts`): `SpaceClient` asks the server for the files of an extension, for someone signed in to it, and `prepareInstall` installs them like a git package. The files are checked against the fingerprint that the server announced. In `apm.yml`: `id: <space>/<number>` with the address of the server in `registry`; in the lockfile: `source: registry`, `resolved_url` and `resolved_hash`.
- `ProjectContext.limits`: what the private spaces of the person let them install from elsewhere. `prepareInstall` refuses the rest (`NOT_ACCEPTED`), and leaves as it is what was installed before.
- `PreparedInstall.removedNames`: the names of the packages that a change removes, whose identity can be a number.
- `contentFingerprint`, `loadSpaces`, `limitsOf`, `refusedBy`, `forgetSpaces`, and the error codes `AUTH_REQUIRED` and `NOT_ACCEPTED`.

### Fixed

- `ahub outdated` without an `apm.yml` said it in French, whatever the language.

## [0.10.2] - 2026-12-27

### Security

- A file written for it could keep whoever reads a package busy for hours, a server that checks the packages of others first of all: thousands of hidden comments, or a front matter with thousands of keys or lists. The check now takes a time in proportion to the size of the files. A front matter longer than 64 KB is not read, a package with an `apm.yml` larger than 256 KB is refused, and the answer of git is read up to 64 MB.
- The security check keeps 100 findings of one rule in one file, and 2,000 for a package; what blocks a package is always among them. `scanFilesInTurns` leaves room for the rest of the program between two files.

## [0.10.1] - 2026-12-27

### Fixed

- Two packages with a skill, a command, an agent or a rule of the same name install together. The one already installed, or else the first, keeps the name; that of the other becomes `<package>-<name>` for all its tools, in its front matter and where its texts mention it (`/setup`, `/kit:setup`, `../setup/`). The names given are recorded in the lockfile (`x-ahub.renamed`), so that they are the same on every computer and never change afterwards. The diagnostic `RENAMED_NOTICE` says them. Files that cannot have another name still stop the installation (`CONFLICT`).

## [0.10.0] - 2026-12-26

### Added

- `settleRepository`: finds where the repository ends in an address that does not say it (`gitlab.com/acme/team/skills/pdf`), with the lockfile or by asking the git host. `DepRef.unsure` marks such an address.

### Changed

- An address with a password in it is refused, without showing the password: git uses the one saved on the computer.
- A folder of a repository outside GitHub is written with `git:` and `path:` apart in `apm.yml`, so that `apm` reads the same repository.

### Fixed

- Private repositories: git now reads the settings of the whole computer, where Git for Windows and macOS say where the sign-ins are saved, and where a company puts its proxy and its certificates. Without a saved sign-in, git is no longer given an empty one, which a host could count as a failed attempt, and the error says how to sign in.
- Repositories in GitLab subgroups, in Azure DevOps (`dev.azure.com/…/_git/…`, `visualstudio.com`, SSH) and on a Bitbucket server (`/scm/…`): the address was cut after two names.
- Files kept in Git LFS are the same on every computer: the pointer that the repository holds, whether Git LFS is installed or not.

## [0.9.0] - 2026-12-26

### Added

- A dependency can be installed without the online services its package connects by itself: `DepRef.connections: false`, kept in `apm.yml` (`x-ahub: { connections: false }`). Programs of the computer stay, and a package that is only a connection keeps it. The plan names what is left out (`leftOut`).
- Registries: a pack tells, for each package, whether it is a task or a software to connect to, whether it is taken by default and how it is installed (`PackChoice`), and how many more it offers.

### Fixed

- A skill without a name in its `SKILL.md` gets the name of its folder, instead of being refused.
- A plan no longer announces, for Codex, OpenCode and Junie, the MCP servers over SSE that these tools cannot use and that are left out.

## [0.8.5] - 2026-12-26

### Fixed

- `alreadyInstalled` of an executable item is true only when the hook or the MCP server is still in the files of the tool. It followed the lockfile alone: in a project received from someone else, a plan that wrote these programs for the first time said they were already installed, instead of listing their commands.

## [0.8.4] - 2026-12-26

### Added

- The files that the texts of a package name outside their folder are installed too: `../../CONNECTORS.md` from a skill, `${CLAUDE_PLUGIN_ROOT}/scripts/report.py` from a command, with the files these ones use. They go once per package in `.agents/shared/<publisher>-<package>/`, for all its tools, and the texts name them there. They appear in the plan, are scanned, updated and removed like the rest. Fifteen packages of the Agenteca catalog sent the assistant to files that were not there, `small-business`, `legal` and `code-modernization` for example.
- `PackageContent.shared`: these files, with what names them.

## [0.8.3] - 2026-12-26

### Added

- The license of a skill is installed next to it. When its folder has none, the nearest `LICENSE`, `COPYING` or `NOTICE` above it in the repository goes along, as the `apm` tool does.
- `apm.lock.yaml` in version 4, the one `apm` writes since its 1.0: it was refused, so a project where `apm install` had run could no longer be opened. A lockfile keeps its version; a new one is still in version 1.
- `PackageContent.packageType`: the type of a package under the names of `apm`.

### Changed

- `apm.lock.yaml` is written with the forms `apm` looks for: the host apart from `repo_url`, its names for `package_type`, and `resolved_ref` only when `apm.yml` asks for a version. Lockfiles of earlier versions are still read.
- In a project where `apm` takes part too, the agents and commands it wrote stay as they are as long as their package does not change.
- A plugin that `apm` installed as a plugin of Claude Code is left to it: updating or removing it with `ahub` is refused with an explanation, where it would have stayed active.

### Fixed

- After an `apm install` in a project of `ahub`, some skills disappeared: those whose license is not in their folder (29 of the 124 packages of the Agenteca catalog that `apm` accepts).
- An MCP server whose author left the address empty is no longer written in the configuration of the tools, where it could not work. A warning names it. Thirteen plugins of `anthropics/knowledge-work-plugins` have some, `gmail` and `google calendar` for example.
- A package recorded by `apm` was reported as updated at each installation.
- `update` and `remove` accept the name shown in the list of installed packages, also when `apm` or the author of a plugin chose another one than the folder.

## [0.8.2] - 2026-12-25

### Changed

- The first installation from a large repository downloads the version and the folder it needs, instead of the whole repository with its history: 0.3 MB instead of 149 for a skill of `github/awesome-copilot`, in 3 seconds instead of 22. The copies already on the computer are still used. Where git (before 2.29) or the server cannot do it, the whole repository is copied as before.
- `apm.lock.yaml`: for a package that is a folder of a repository, the hash of that folder is recorded, under `x-ahub`, instead of the one of the whole repository in `tree_sha256`. A lockfile written by an earlier version is checked as before, then updated.

### Fixed

- Removing a package takes away the `opencode.json` that `ahub` created for it, even when `ahub install` was replayed in between or when two packages shared the file. The record of its `$schema` was lost, and the file stayed with that line alone. A project already in that state is cleaned up too.
- `apm.lock.yaml` lists the MCP servers only: `mcp_servers` also named `$schema` (OpenCode) and `mcp_servers` (Mistral Vibe). Replaying an installation no longer changes the lockfile.

## [0.8.1] - 2026-12-24

### Added

- `PreparedInstall.appliesTo`: the tools a change is for, those of the packages it names, brings, updates or removes. `targets` stays the tools of the project, which may have others.

## [0.8.0] - 2026-12-24

### Added

- Packs: the ready-made sets of packages that an Agenteca catalog offers for a job. `loadPacks(registry, ctx)` lists them, in the language of ahub, and `loadPack(registry, name, ctx)` gives the packages of one, in its order.

### Changed

- What the security check finds is said in plain words, in the five languages: « Mentions places where passwords or access keys are kept » rather than « Reference to local secrets ». The rules, their identifiers and their severity do not change.

## [0.7.0] - 2026-12-23

### Added

- `title` on the entries of a catalog: what the package does in a few words, in the language of ahub, when an Agenteca server gives it.

## [0.6.0] - 2026-12-22

### Added

- `listSkills(ctx)`: the skills in the folders of each tool, installed by Agenteca or written by the user, with the tools that read each copy. `skillFolders(target, scope)` gives these folders, including the ones a tool also reads according to its documentation (Cursor and OpenCode read `.claude/skills/`; checked on 22 December 2026).
- `planCopy(ctx, { from, to, skills })` prepares the copy of skills from one tool to others, as a request for `prepareInstall`. New field `give` of the request: tools given to some dependencies on top of the ones they have, the others keeping theirs, with no new resolution.
- `changes` on an updated package: skills, agents, commands, instructions, hooks, MCP servers and scripts added, changed or removed, files, and the comparison page of GitHub or GitLab. Read from the version installed, in the local copy of the repository; absent when it can no longer be read. Also `describeChanges()`, `compareUrl()`, `isScript()`.
- `summary.scripts`: the scripts among the files of a package.

### Changed

- `searchRegistries` sends the query to Agenteca servers and keeps the order of their answers: they know the translations, the synonyms and the examples of requests. The other registries are still searched locally. A package named exactly like the query comes first.

## [0.5.2] - 2026-12-22

### Added

- Agents and commands reach the tools that have none, as skills: agents for DeepSeek Harness and TRAE, commands for DeepSeek Harness and Kimi Code. A skill of the same name says to follow the agent's or the command's instructions, with the same bytes for every tool and every language, so that one copy is shared. A name not valid for a skill, or taken, is reported and skipped. The audit of the catalog on 21/12 found 27 packages that installed nothing in one of these tools.
- `deployableTargets(content)` and `summary.deployableTargets` of an inspection: the tools for which installing a package writes something. An audit of the 133 packages of the catalog on 21/12 found 27 listed for tools where they install nothing (agents for DeepSeek Harness or TRAE, a package whose only hook runs one of its scripts).
- Warning `PACKAGE_NOTHING_TO_INSTALL` when a package added or updated writes nothing for the chosen tools.
- Each executable item of an installation (`ExecutableNotice`) gives the package that brings it (`package`) and whether the same version of that package already deployed it for that tool (`alreadyInstalled`): it was accepted at an earlier installation.

## [0.5.1] - 2026-12-21

### Fixed

- The tools chosen for an installation (`targets` of the request, `--tool` in `ahub`) now apply only to the packages the request names: those added, or those updated by name. The other packages keep their tools. Before, they applied to the whole project for that run without being written to `apm.yml`: adding a package for one tool removed the files of the other tools for every package already installed, and the next `install` wrote them again. With no package named (`install`, `update` of everything), the chosen tools apply to every package and become the project's.
- The choice is written in `apm.yml`: the chosen tools are added to `targets`, and a dependency whose tools differ from the project's gets its own `targets:` (object form, OpenAPM §4.3.2), so that `install` and the `apm` tool reproduce it. A removal ignores the chosen tools.
- A transitive package is deployed to the tools of the package that brought it in, not to every tool of the project.

### Added

- `ManifestFile.setTargets()` declares the project's tools, before `dependencies`, in place of a `target:` key.

### Changed

- The homepage of the package is https://agenteca.org.

## [0.5.0] - 2026-12-20

### Added

- New target `junie`: Junie, the coding agent of JetBrains (IDE plugin and CLI). Skills in `.agents/skills/` (`~/.junie/skills/` in user scope), agents `.junie/agents/`, commands `.junie/commands/` (`$ARGUMENTS` becomes `$prompt`), unscoped rules `.junie/rules/`, MCP servers `.junie/mcp/mcp.json`, hooks in `~/.junie/config.json` (user scope only). Paths checked in the official documentation on 20 December 2026.

## [0.4.2] - 2026-12-20

### Added

- An Agenteca server is asked for the descriptions in the language of ahub (`AHUB_LANG`, `--lang`): a catalog entry gets the translated `description` and its `descriptionLanguage` when the catalog has one.

## [0.4.1] - 2026-12-20

### Changed

- Scan: `curl … | sh` (AHUB-P001) in Markdown documentation is now a warning, not a blocking finding. It is often the official installer of a tool, which the model reads and the assistant asks before running. It still blocks in scripts, hooks and configuration, and encoded execution (AHUB-P002) still blocks everywhere.

## [0.4.0] - 2026-12-19

### Added

- Ten new targets, with paths checked in each official documentation: Antigravity (`antigravity`), CodeBuddy (`codebuddy`), DeepSeek Harness (`deepseek`, skills only), Gemini CLI (`gemini`), Kimi Code (`kimi`), Mistral Vibe (`mistral`), Qoder (`qoder`), Qwen Code (`qwen`), TRAE (`trae`) and ZCode (`zcode`). What a tool cannot receive is reported, never guessed (see the README).
- `TARGET_LABELS`: product name of each target.
- A manifest may declare these targets in `targets:` (beyond the canonical OpenAPM identifiers).
- TOML merge: an item added to a list is written as an array of tables (`[[hooks]]`) and removed cleanly.

## [0.3.0] - 2026-12-19

### Changed

- Version aligned with `@agenteca/cli` 0.3.0 (`ahub login` and `ahub publish`); no change in the library.

## [0.2.5] - 2026-12-14

### Added

- A package of an Agenteca server keeps its address in the API of that server (`apiUrl` of the catalog entry), where its files can be read without cloning its repository.
- `inspectServedPackage`: reads a package from the files of an indexed version as an Agenteca server serves them, with the same analysis and the same local security scan as `inspectPackage`, and no git. A file path that would leave the package folder is refused.

## [0.2.4] - 2026-12-13

### Fixed

- A package made of a single file (an agent, a prompt or instructions in a folder of a larger repository) takes the `description` of the front matter of that file when it has no manifest: such agents used to have no description.

## [0.2.3] - 2026-12-13

### Fixed

- The local copy of a package repository holds its branches and tags only (`git clone --bare`), no longer every pull request GitHub publishes (`refs/pull/*`): 6.7 MB instead of 460 MB for `anthropics/skills`, and its first reading takes about 4 seconds instead of 75. Copies made by earlier versions are made again once. A commit that only a pull request leads to is fetched on demand (`fetchCommit()`).

## [0.2.2] - 2026-12-13

### Fixed

- `matchesQuery()` also searches the source of an entry, which names its publisher: searching for `anthropic` or `openai` finds their packages (they rank after the ones whose name or labels match).

## [0.2.1] - 2026-12-13

### Fixed

- `searchRegistries()` returns the most relevant entries first: the exact name, then the names, tags and category that contain every term, then the descriptions; equally relevant entries by GitHub stars, then installs (`relevance()`, `rankEntries()`). Results used to come in the order of the catalog listing.

## [0.2.0] - 2026-12-13

### Added

- OpenCode target (`opencode`): subagents, commands and instructions in `.opencode/` (`~/.config/opencode/` in user scope), skills in `.agents/skills/`, MCP servers and instruction paths merged into `opencode.json` (or an existing `opencode.jsonc`). Hooks are reported, not deployed. Adapters receive `exists()` to merge into the configuration file in use; merged files can be of kind `instructions`.
- The official Agenteca catalog is a built-in registry (`agenteca`): `effectiveRegistries()` adds it to the configured ones unless the user turned it off (`disabledDefaults` in `config.json`) or configured one of the same name or address. `AHUB_DEFAULT_REGISTRY` replaces its address; an empty value turns it off. Its address (`DEFAULT_REGISTRY_URL`) is `https://agenteca.org`.
- Entries of an Agenteca server keep the `webUrl` of their page on the catalog site, the GitHub `stars` of their repository and their `rating` (only when there are ratings), and their `installs` (only when there are some).
- Anonymous install counts: `installCountOff()` (setting `installCount: false` in `config.json`, `DO_NOT_TRACK`, continuous integration), `matchInstalls()` finds the Agenteca catalog that lists each installed package, `sendInstalls()` reports its name, version and tool there and never fails, `fetchWithDeadline()` bounds the time spent.

## [0.1.0] - 2026-11-10

### Added

- Reading and rewriting `apm.yml` (OpenAPM v0.1), keeping comments, unknown keys and `x-*` extensions.
- Parsing of dependency references (string and object forms), canonical normalisation.
- Reading and writing `apm.lock.yaml`: `tree_sha256`, per-file hashes, unknown fields kept.
- Git resolution: SemVer tags (node-semver dialect), intersection of ranges across dependency chains, lockfile replay, frozen mode.
- Package reading: `.apm/`, lone `SKILL.md`, `skills/` collection, Claude plugin, hooks package.
- Adapters for Claude Code, Codex, GitHub Copilot and Cursor, in project and user scope.
- Deployment and removal with detection of files edited by hand; targeted merge of shared configuration files (JSON, JSONC, TOML).
- Security scan (hidden Unicode, suspicious patterns) and SARIF 2.1.0 report.
- Reading and export of native marketplaces (Claude Code, Codex, Copilot CLI, Cursor); registry client.
- Translation of messages: English source, catalogs for French, Spanish, Chinese and Hindi (`src/i18n.ts`, `src/locales/`).
