# summary

Install Warden instructions and a usage skill for coding agents.

# description

Add or refresh Warden's managed block in AGENTS.md and copy the bundled Warden skill into the selected agents' project skill directories. The current directory is the default project directory. Requires Node.js 22.20 or later with npm and npx on PATH. No Salesforce org authorization is required.

# examples

- <%= config.bin %> <%= command.id %>

- <%= config.bin %> <%= command.id %> --directory "../Support Project" --agent codex --yes

# flags.agent.summary

Skills CLI agent ID, such as codex or claude-code. Use "*" to select all agents.

# flags.directory.summary

Existing project directory. Defaults to the current directory.

# flags.yes.summary

Skip confirmation prompts from the skills CLI.
