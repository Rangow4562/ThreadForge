# Engineering runtime image

This image is the preloaded runtime for the opt-in Engineering adapter. It
contains the Threadforge Python package with the `workspace` dependencies, the
Apache-licensed Archipelago runner and `harness_eng`, and no benchmark tasks,
evaluator checkout, model weights, credentials, or result data.

The recipe targets `linux/amd64` and Python 3.12. It uses the exact base image in
`base-image.txt`, hash-locked runtime dependencies in
`requirements-linux-x86_64-py312.lock`, and hash-locked wheel-build tools in
`build-requirements.lock`. The runtime lock is generated from
`python/pyproject.toml`'s `workspace` extra with `constraints.txt`; both lock
files contain hashes and are installed with pip's `--require-hashes` mode.
Named Buildx contexts limit source inputs to `python/`, `domains/workspace/`,
and `third_party/archipelago/`; the Python context's `.dockerignore` excludes
build outputs, tests, caches, and generated runtime assets.

The image installs its runtime as root, sets `/opt/threadforge` to mode
`0555`, and runs the final image as UID/GID `65532`. It avoids recursively
rewriting permissions on every installed dependency. Engineering task
containers additionally use a read-only root filesystem, with only their
task-scoped output mount writable. LiteLLM uses its bundled model-cost map via
`LITELLM_LOCAL_MODEL_COST_MAP=True`, so importing the runtime does not attempt
to fetch model metadata from the network.

From the repository root, run:

```powershell
.\containers\engineering\build.ps1
```

The script requires a local Docker default context, Buildx, and Python, and
builds without publishing. It saves the Docker archive to a temporary file by
default; pass `-ArchivePath <path>` to retain the archive for a downstream
candidate pipeline. A requested archive is written to a unique temporary file
in the same directory and atomically moved into place only after verification;
an output created concurrently is never replaced, and failed temporary output
is removed. The script prints a metadata-only
`threadforge.engineering-image-build.v2` receipt. `image_id` is the immutable
local `sha256:<image-id>` accepted by the runtime pin; `image_config_digest`
is computed from the exact config JSON bytes referenced by the saved archive's
`manifest.json`. This avoids assuming the local image ID is the archive config
digest: BuildKit provenance may make the local ID identify an image index.
Archive verification uses `image_config_digest` while runtime pinning
continues to use `image_id`. `tag` is only a local convenience label. Copy
`image_id` into the private runtime-pin request's `--image` value.
The build itself needs network access to retrieve the pinned base and
hash-verified packages; the running benchmark container has no network and
never pulls an image.

The base digest and dependency locks make build inputs explicit, but a built
image is not benchmark acceptance evidence. Record the returned image ID in
the external runtime pin, perform the required license review, and validate
the image with the real local Docker engine before using it for any benchmark.
Do not publish the image or benchmark data as part of this build helper.

To refresh dependencies, update the constraints intentionally and regenerate
the lock files with `uv pip compile` for Python 3.12 and
`x86_64-unknown-linux-gnu`; review the package/version changes and rerun the
image validation before replacing a pin.
