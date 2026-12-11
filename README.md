# AI User Portal

Developers sign in with your SSO and see their Prisma AIRS AI Gateway workspaces, API keys, usage and models. It only reads from Strata Cloud Manager.

```sh
curl -fsSL https://paloaltonetworks.github.io/ai-user-portal/install.sh | sh
```

The command installs the `ai-user-portal` binary on macOS or Linux and opens the admin console.

To set up from the terminal instead, without a browser:

```sh
curl -fsSL https://paloaltonetworks.github.io/ai-user-portal/install.sh | sh -s -- up --creds sa.txt --gateway https://gateway.example.com/v1
```

## Disclaimer

AI User Portal is an open-source project maintained by its community. It is not an official Palo Alto Networks product, and Palo Alto Networks does not support it. It is updated from time to time and is not an actively supported product. Review the code fully before you run it. You are responsible for any security or other risks that come from running it.

## Two apps, one binary

| App | Runs on | Start it with |
|---|---|---|
| Admin console | Your machine, `127.0.0.1:4100` | `ai-user-portal admin` |
| User portal | Your infrastructure, port 3000 | `ai-user-portal`, or the image `ghcr.io/paloaltonetworks/ai-user-portal` |

The admin console runs Setup, saves it in `~/.ai-user-portal/config.json`, and generates the user portal's deployment files on its Deploy page.

## Docs

- [Install](https://paloaltonetworks.github.io/ai-user-portal/install.html)
- [Scale](https://paloaltonetworks.github.io/ai-user-portal/deploy.html)
- [Architecture](https://paloaltonetworks.github.io/ai-user-portal/architecture.html)
- [Changelog](CHANGELOG.md)

## Contributing

[CONTRIBUTING.md](CONTRIBUTING.md) covers local development, where things are, and how a change ships. Report security issues as [SECURITY.md](SECURITY.md) says, not in a public issue.

## License

[MIT](LICENSE)
