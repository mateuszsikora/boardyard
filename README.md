# boardyard

A zero-configuration farm of ESP dev boards on a Raspberry Pi. Agents, and the people they work for, lease a board, flash it, and talk to its serial port through an RFC2217 tunnel, as if it were plugged into their own machine.

boardyard is in development and has no release yet; the release pipeline publishes prereleases until 1.0. The repository holds the specification, the plan for v1, and the workspace the code is being built in.

The farm has one account, the owner's, created once on a fresh install, and agents use API tokens the owner creates; every route but the health check, the version, first run and sign-in needs one or the other. See [the server](docs/features/server-user.md) and [authentication](docs/features/auth-user.md).

## Documentation

- [Specification](docs/spec.md): what boardyard is for and what v1 does.
- [Plan](docs/plan.md): how v1 is built, unit by unit.
- [Documentation index](docs/README.md): every other document.
- [Install guide](docs/guides/install.md): running the farm as a Docker container on a Raspberry Pi; start here to set up a farm.
- [Host setup](docs/guides/host-setup.md): optional hardening of the Raspberry Pi (watchdog, `/data` on an SSD, read-only root).
- [Hardware checklist](docs/guides/hardware-checklist.md): the checks on real boards that close each milestone, and their results.
- [Agent instructions](docs/guides/agent-instructions.md): what an agent using the farm should know, to paste into its `CLAUDE.md` or install as the skill `skills/boardyard`.
- [Development guide](docs/guides/development.md): setting up a working copy, the commands, CI, releases.
- [Contributing](CONTRIBUTING.md): branches, commits, pull requests and merging.
- [AGENTS.md](AGENTS.md): instructions for coding agents working on this repository.

## License

[MIT](LICENSE).
