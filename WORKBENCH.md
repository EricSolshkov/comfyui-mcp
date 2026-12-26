# Workbench branch

This branch starts at upstream `v1.2.1`. Use it with the [panel workbench branch](https://github.com/EricSolshkov/comfyui-mcp-panel/tree/workbench). Merge upstream changes on an integration branch and test both components before advancing a deployment.

## Render results

* A canvas render cannot start an agent turn. Older panels still receive a transport receipt. Explicit questions and answers retain their delivery mechanism.
* `panel_run` returns queue information. Use `panel_wait` with the exact prompt IDs when a result is needed. A timeout leaves the render running. Read file references with `get_history` and pixels with `get_image`.
* The Ollama and OpenAI-compatible tool loop can confirm the actual images included in an accepted request. Preview events are scoped to the originating connection and tool call. Backends without this evidence produce no preview.
* Full, compact and SDK registrations share the same definitions. The embedded panel opts into an audio/video display policy. External MCP connections retain the default `panel_show_media` behavior.

## Checks

Use Node 24 and the committed npm lockfile. After `npm ci --ignore-scripts`, run `npm run build` and the focused tests below.

```sh
npx vitest run render-observation tool-image-preview panel-wait panel-pull-transport vocabulary-handshake
npm run vocab:export
git diff --exit-code -- docs/design/tool-vocabulary.json
```

When the catalog changes, update the paired panel's vendored export and its handshake test in the same integration cycle. Deploy the compiled entry point with automatic upstream updates disabled.
