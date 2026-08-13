# Operating sandboxd on Debian

This runbook is for the personal, single-user deployment on a Debian 12-or-newer
KVM host. sandboxd listens on a Unix socket, runs as a dedicated system user,
and stores both its journal and smolvm's persistent disks below
`/var/lib/sandboxd`.

## Install or update

The host needs Node 24 on the system PATH (`/usr/local/bin`, `/usr/bin`, or
`/bin`), `/dev/kvm`, and a `kvm` group. A Node installation that exists only in
an interactive user's profile is not visible to the service. Build the
checked-out revision before installing it:

```sh
npm ci
npm run typecheck
sudo install -d -o root -g root -m 0755 /opt/sandboxd
sudo rsync -a --delete --exclude .git --exclude node_modules ./ /opt/sandboxd/
sudo npm ci --omit=dev --prefix /opt/sandboxd
sudo install -d -o root -g sandboxd -m 0750 /etc/sandboxd
sudo install -o root -g sandboxd -m 0640 deploy/systemd/sandboxd.env.example /etc/sandboxd/sandboxd.env
sudo install -o root -g root -m 0644 deploy/systemd/sandboxd.service /etc/systemd/system/sandboxd.service
```

Create the service identity once. It needs membership in `kvm`, but no login
shell or home directory:

```sh
sudo useradd --system --no-create-home --home-dir /var/lib/sandboxd --shell /usr/sbin/nologin sandboxd
sudo usermod -a -G kvm sandboxd
```

Edit `/etc/sandboxd/sandboxd.env` and replace the image placeholder with a
digest-pinned manifest for the machine architecture. Known Node 24 Bookworm
manifests from the 1.7.7 acceptance run are:

- amd64: `docker.io/library/node@sha256:f6d02cf1353049cf3658e6ce9ec03c6877a6479495f122062d195e2279d01055`
- arm64: `docker.io/library/node@sha256:7e4b2953088599075c288871d109e23bc7a33384b96ca443a7cfb7b5c318b099`

Then validate and start the service:

```sh
sudo systemd-analyze verify /etc/systemd/system/sandboxd.service
sudo systemctl daemon-reload
sudo systemctl enable --now sandboxd
sudo systemctl status sandboxd
sudo journalctl -u sandboxd -n 100 --no-pager
```

The first start creates `/var/lib/sandboxd/state/dev-grant` with mode 0600.
Run the client as the service account, or deliberately copy the grant to the
personal operator account with equally restrictive permissions. Do not make
the socket or grant world-readable.

## Health and ordinary operation

The daemon prints one JSON listening record after startup. A stronger smoke
test authenticates and asks for capabilities:

```sh
sudo -u sandboxd env SANDBOXD_STATE_ROOT=/var/lib/sandboxd/state \
  node /opt/sandboxd/packages/client/dist/cli.js capabilities
```

The journal is the authority for sandbox state. smolvm's database and disks
live under the service's `XDG_DATA_HOME` and `XDG_CACHE_HOME`; do not run the
daemon sometimes as `root` and sometimes as `sandboxd`, because those users
would see different machine stores.

Runtime maintenance checks durable expiry deadlines every 60 seconds and then
runs checkpoint, ref, operation-ledger, command-spool, machine, disk, and port
retention. Startup reconciliation runs the same cleanup before opening the RPC
socket. A failed cleanup remains journaled and is retried at the next pass or
restart.

## Restart, failure, and recovery

Use `systemctl restart sandboxd` for an ordinary upgrade. The service's
control-group kill policy ensures a crashed daemon cannot leave its VMM child
processes running. On restart, sandboxd:

1. validates and repairs checkpoint staging state;
2. terminalizes commands that could not survive the daemon exit;
3. resolves transitional lifecycle rows;
4. expires overdue sandboxes before reconnecting live ones;
5. reconnects persistent machines; and
6. garbage-collects terminal resources and retained artifacts.

Inspect recovery through the journaled events and service logs. Do not delete
an individual smolvm disk behind sandboxd to “repair” it; a missing machine is
a supported recovery input, and the reconciler will mark the sandbox
truthfully. If manual deletion is unavoidable, stop sandboxd first and retain a
copy of both state trees for diagnosis.

## Backup and restore

A consistent backup requires the service to be stopped. Back up the entire
directory, not only `journal.sqlite3`: checkpoints are separate files, while
smolvm keeps its database and persistent disks in the XDG subdirectories.

```sh
sudo systemctl stop sandboxd
sudo tar --xattrs --acls -C /var/lib -czf /var/backups/sandboxd-$(date +%F).tar.gz sandboxd
sudo systemctl start sandboxd
```

Restore only onto a stopped service, preserve ownership and mode, and restore
the whole tree to `/var/lib/sandboxd`. Start the same sandboxd/smolmachines
revision first; after it starts successfully, perform version upgrades one at
a time. The dev grant is authority and is part of the backup.

## Trusted repository image definitions

This is a personal deployment, so a repository-defined `.sandbox/Dockerfile`
or root `Dockerfile` is trusted build input. `.sandbox/Dockerfile` takes
precedence when both exist, and the repository root remains the build context.
Image preparation is an operator action: the long-running daemon does not need
access to a Docker socket, and the RPC still has no image selection field.

The builder needs Docker Buildx and registry credentials with push access. Run
this from the built sandboxd checkout (the repository being prepared may be
elsewhere):

```sh
node packages/daemon/dist/bin/sandboxd-admin.js prepare-image \
  --repository /path/to/trusted/repository \
  --default-image docker.io/library/node@sha256:REPLACE_WITH_64_LOWERCASE_HEX_DIGEST \
  --image-repository ghcr.io/owner/sandboxd-repository \
  --platform linux/amd64
```

Use `linux/amd64` for `debian-mbp`. The command first checks for a regular
`.sandbox/Dockerfile`, then a regular root `Dockerfile`. A symlinked `.sandbox`
directory or Dockerfile, and repositories containing the reserved `.sandboxd`
path, are rejected. It runs a single-platform `docker buildx build --push`,
reads the registry manifest digest from Buildx metadata, and prints JSON like:

```json
{
  "source": "dockerfile",
  "image": "ghcr.io/owner/sandboxd-repository@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "platform": "linux/amd64"
}
```

Copy the returned `image` value to `SANDBOXD_MACHINE_IMAGE` in
`/etc/sandboxd/sandboxd.env`, then restart sandboxd. The temporary transport
tag may move on later builds; sandboxd consumes only the returned immutable
digest. Docker's existing credential store supplies registry authentication;
sandboxd neither reads nor records those credentials.

If neither Dockerfile exists, `--image-repository` may be omitted. The command
returns `{"source":"configured-default", ...}` with the unchanged pinned
default image, and the normal workflow runs a fresh `npm ci` after upload.

The resulting materialization policy is:

1. `.sandbox/Dockerfile`, or the root `Dockerfile` when it is absent, may build
   the repository environment. The build occurs as an explicit preparation
   step and produces an OCI image using the repository root as its context.
2. sandboxd resolves that result to a digest and records/selects the digest as
   daemon configuration. RPC callers still cannot submit arbitrary image
   references.
3. Without either Dockerfile, use the configured Node/Wrangler base image and
   run a fresh `npm ci` after workspace upload.

`.sandboxd` remains reserved for daemon workspace metadata and is rejected in
uploaded/downloaded archives. The optional repository environment definition
is therefore `.sandbox/Dockerfile` or the root `Dockerfile`, not content under
`.sandboxd`.

Dockerfile detection, building, and digest resolution are implemented by
`sandboxd-admin prepare-image`. sandboxd does not interpret provider-specific
machine definition formats; providers consume the daemon-selected OCI image
and sandboxd's own resource and lifecycle policy. Prepared golden VMs and
`forkBatch()` remain an optimization after correctness and image provenance
are stable.

## Acceptance on Debian

Run the deterministic suite first, then the real target as the same account
that owns the smolvm stores:

```sh
npm test
npm run typecheck
sudo -u sandboxd env \
  HOME=/var/lib/sandboxd \
  XDG_DATA_HOME=/var/lib/sandboxd/smol-data \
  XDG_CACHE_HOME=/var/lib/sandboxd/smol-cache \
  SANDBOXD_IT=1 \
  SANDBOXD_MACHINE_IMAGE='docker.io/library/node@sha256:f6d02cf1353049cf3658e6ce9ec03c6877a6479495f122062d195e2279d01055' \
  npm run test:integration --prefix /opt/sandboxd
```

See [`test/ACCEPTANCE.md`](../test/ACCEPTANCE.md) for the requirement-to-test
map and the division between real-boundary and deterministic failure tests.
