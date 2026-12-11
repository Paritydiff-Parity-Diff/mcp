# ParityDiff API Evidence

Review which supported local HTTP or SDK calls match captured breaking API
changes, with finding IDs, source timestamps and explicit coverage limits.
This public workflow requires Node.js 24 and Git. It needs no ParityDiff account,
payment or private workspace connection. Public evidence requires network access.

Version 0.2.0 is prepared locally; its npm release must exist before installing
this pinned plugin. Until then, test the source server as described in the root
README. This is not an accepted Awesome Copilot listing.

## Enable a repository

The shipped connection exposes public evidence only. To enable its local tool,
edit the server arguments in your client's MCP configuration and restart:

```json
{
  "mcpServers": {
    "paritydiff": {
      "type": "stdio",
      "command": "npx",
      "args": [
        "-y",
        "@paritydiff/mcp@0.2.0",
        "--allow-local-repo",
        "/absolute/path/to/your/project"
      ]
    }
  }
}
```

Select the Git checkout root yourself. On Windows use an absolute drive path
with escaped backslashes. The assistant cannot supply another path to the tool.
Default installation grants no local scan permission. Stop the server or remove
the flag to revoke it. A checkout replacement requires a restart.

## Use it

Ask: "Review captured breaking changes in OpenAI release <release ID> against
the repository I allowed. Show matched calls, finding IDs and unresolved
coverage. Do not change files."

The bundled `review-api-call-sites` skill selects exact evidence, invokes
`check_local_call_sites` after consent, and ties each match to its captured
change. The tool supports bounded JavaScript/TypeScript HTTP calls and mapped
SDK calls. Installed package metadata gates SDK versions when available.
It returns relative filenames and lines to the assistant without sending source
or URL queries to ParityDiff. The assistant client's own data policy applies.

Dynamic calls, wrappers, other languages, skipped files and unavailable SDK
metadata require further review. Zero matches is not a compatibility verdict.
The workflow does not generate repairs, buy credits, or connect a workspace.
