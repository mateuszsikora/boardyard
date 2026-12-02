# boardyard

A zero-configuration farm of ESP dev boards on a Raspberry Pi. Agents, and the people they work for, lease a board, flash it, and talk to its serial port through an RFC2217 tunnel, as if it were plugged into their own machine.

boardyard is in development and has no release yet; the release pipeline publishes prereleases until 1.0. The repository holds the specification, the plan for v1, and the workspace the code is being built in.

The first milestone (M1) is for development only: its server has no authentication, so every client that reaches it can use and administer the farm. It refuses to start unless `BOARDYARD_INSECURE_OPEN=1` is set; run it only on a development network. Accounts and agent tokens arrive with M2. See [the server](docs/features/server-user.md) and [authentication](docs/features/auth-user.md).

## Documentation

- [Specification](docs/spec.md): what boardyard is for and what v1 does.
- [Plan](docs/plan.md): how v1 is built, unit by unit.
- [Documentation index](docs/README.md): every other document.
- [Install guide](docs/guides/install.md): running the farm as a Docker container on a Raspberry Pi; start here to set up a farm.
- [Host setup](docs/guides/host-setup.md): optional hardening of the Raspberry Pi (watchdog, `/data` on an SSD, read-only root).
- [Hardware checklist](docs/guides/hardware-checklist.md): the checks on real boards that close each milestone, and their results.
- [Development guide](docs/guides/development.md): setting up a working copy, the commands, CI, releases.
- [Contributing](CONTRIBUTING.md): branches, commits, pull requests and merging.
- [AGENTS.md](AGENTS.md): instructions for coding agents working on this repository.

## License

[MIT](LICENSE).
