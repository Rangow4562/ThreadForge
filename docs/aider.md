# Aider approved procedure access

Threadforge provides two opt-in routes for loading one approved procedure into Aider: an explicit per-run `--read` command, or a separately managed project `.aider.conf.yml` `read` entry. Aider receives the file as read-only chat context; this does not make the workspace or Aider's tools read-only.

Export a procedure only after its Threadforge review and privacy approval:

```powershell
threadforge procedure export-skill --project-root . --id <approved-procedure-id> --privacy-reviewed
```

Pass the export path and exact SHA-256 reported by the export command to the adapter:

```powershell
npm.cmd --prefix adapters run adapter -- aider skills install --project-root <absolute-project-path> --skill-file <exported-SKILL.md> --sha256 <export-digest>
```

The installer writes the immutable export under `.agents/skills/<generated-name>/SKILL.md`, using the shared ownership marker and lock. It rejects digest mismatches, unowned conflicts, symlinked paths, and edited installed content; neighboring skills are preserved. It does not read or modify `.aider.conf.yml`, user-global settings, credentials, project trust, or permissions.

The skill installer does not edit `.aider.conf.yml`. Its result includes the exact explicit load command. From the project root, start Aider with that command, for example:

```powershell
aider --read ".agents/skills/<generated-name>/SKILL.md"
```

The file is read-only context to Aider, but its content remains untrusted guidance and never grants Threadforge or Aider execution authorization.

## Optional project auto-read

To persistently add the exact installed export to this project's Aider read-only context list, opt in with a separate command:

```powershell
npm.cmd --prefix adapters run adapter -- aider skills auto-read install --project-root <absolute-project-path> --skill-file <exported-SKILL.md> --sha256 <export-digest>
```

The command requires the matching Threadforge-owned skill to already be installed. It manages only the top-level `read` list in `.aider.conf.yml`; unrelated YAML values, comments, line-ending style, and other read paths are preserved. Invalid/duplicate YAML keys, unsupported `read` shapes, symlinks, edited skill bytes, and config races fail without overwriting the file. If the exact path is already present but is not Threadforge-owned, Threadforge reports it and leaves it unclaimed.

Remove only Threadforge's owned entry with the same verified export:

```powershell
npm.cmd --prefix adapters run adapter -- aider skills auto-read uninstall --project-root <absolute-project-path> --skill-file <exported-SKILL.md> --sha256 <export-digest>
```

Uninstall leaves user-owned read entries and settings intact; if the user changes or removes the managed entry, Threadforge will not overwrite or remove their replacement. Uninstalling the Threadforge skill also removes its managed auto-read entry first. The ownership record is content-free apart from the relative skill path and export SHA-256, stored under `.threadforge/aider-auto-read/`; no absolute project path or credential is recorded. Auto-read is explicit project context loading, not execution authorization, project trust, tool restriction, or permission enforcement.

Remove the staged copy with the same export and digest:

```powershell
npm.cmd --prefix adapters run adapter -- aider skills uninstall --project-root <absolute-project-path> --skill-file <exported-SKILL.md> --sha256 <export-digest>
```

Local CLI tests cover the explicit install/uninstall path and the opt-in project-config lifecycle, including idempotence, user-owned entries, YAML preservation, edited paths, and authority boundaries. The optional [`live-aider-handoff-smoke.ps1`](../scripts/live-aider-handoff-smoke.ps1) run on November 19, 2026 used Aider `0.86.2` to load a Threadforge-generated synthetic handoff brief as read-only context; the source trace hash stayed unchanged and the fixture marker was not echoed. It emits a path-free [versioned receipt](../schema/aider-handoff-live-smoke-v1.schema.json) and uses an isolated home, dummy API key, loopback-only endpoint, and `AIDER_EXIT=true`, so it does not test normal interactive model use. Threadforge-exported approved procedures, task outcomes, and cross-harness retrieval remain unverified.

The optional `npm.cmd --prefix adapters run test:aider-procedure-host` smoke tests the managed project-config route against an installed Aider CLI. It uses the Go CLI to create a disposable SQLite draft, records explicitly synthetic validation and approval fixtures, exports the procedure through `threadforge procedure export-skill`, installs that digest-bound export with the adapter, then invokes Aider without `--read`. A loopback mock provider confirms the exported procedure reached Aider's request. The home, database, histories, CLI binary, and project are temporary; the child environment is allowlisted; proxy requests are sent to a local deny endpoint and counted in the content-free [v1 receipt](../schema/aider-procedure-host-smoke-v1.schema.json). The receipt requires `approval_is_synthetic=true` and `real_model_invocations=0`. Run it from a checkout with Go and Aider available. Set `THREADFORGE_AIDER_RUNNER` to a JSON array such as `["uvx","--offline","--from","aider-chat==0.86.2","aider"]` when Aider is not directly on `PATH`. Verification on December 30, 2026 passed with that offline runner and Aider `0.86.2`: the loopback fixture received exactly one request, three proxy requests were blocked, the source artifact was unchanged, and real-model invocations were zero. Direct `aider` was not on `PATH`; the offline runner avoided network access. This proves the selected-version exporter-to-config-to-context transport only; synthetic approval/validation is not human acceptance, and the smoke does not prove held-out efficacy, task outcomes, or cross-harness success.
