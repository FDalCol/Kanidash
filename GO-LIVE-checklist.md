# GO-LIVE checklist — public GitHub publish (v1.4.0)

Publishing Kanidash v1.4.0 to **github.com/FDalCol/Kanidash**.
Release notes: the `[1.4.0]` section of `CHANGELOG.md`.

## 1. Pre-flight (local)

- [ ] `npm install && npm run check` is green.
- [ ] On a Docker host: `bash test/integration.sh` — must print
      `creating basic OAuth2 client` and
      `public + basic OAuth2 and SSO endpoints OK`.
- [ ] No secrets in the working tree. Real credentials may only live in
      `deploy/out/`, `deploy/tls/` (git-ignored).
- [ ] `git check-ignore -v deploy/tls/key.pem` succeeds.
- [ ] `package.json` version is `1.4.0`; CHANGELOG `[1.4.0]` is dated;
      README compatibility table says v1.4.0.
- [ ] `js/config.js` defaults are `idm.example.com` placeholders.

## 2. Repository About (web UI)

- [ ] Description names Kanidash, the Kanidm range (1.10.x / 1.11.x / 1.12.x) and
      that it is a fork of Shenasa.
- [ ] Topics: `kanidm`, `identity-management`, `admin-ui`, `webauthn`,
      `passkeys`, `fido2`, `oidc`, `oauth2`, `rbac`, `vanilla-javascript`,
      `security`.
- [ ] Protect `main` (PR + CI green, no force-push).
- [ ] Forks start with Issues and Actions off: enable both.
- [ ] Security: Dependabot alerts, private vulnerability reporting
      (SECURITY.md is in place).

## 3. Commit, tag, release

Follow **`docs/RELEASING.md` §1–2**.

- [ ] CI is green on `main`, integration job included.
- [ ] Annotated tag `v1.4.0`. The `v1.0.0`–`v1.3.0` tags belong to Shenasa.
- [ ] CHANGELOG `[Unreleased]` is empty, or the workflow refuses the tag.
- [ ] `git push origin main`, then `git push origin v1.4.0`. The tag runs
      `release.yml`: checks, zip, image on GHCR, draft release.
- [ ] Review the draft (notes, zip, `.sha256`) and publish it.
- [ ] The package `ghcr.io/fdalcol/kanidash-ui` is public.

## 4. Production host (after the tag exists)

- [ ] `bash deploy/setup.sh idm.example.com` (or two-domain). On a host
      that already runs Kanidm, back up first and follow
      `deploy/README.md` "Upgrading Kanidm": the zip pins 1.12.4, and
      Kanidm can neither downgrade nor skip a minor release.
- [ ] Replace the quickstart CA with publicly trusted certificates.
- [ ] Store the **new** `idm_admin` password (bootstrap rotates it).
- [ ] Verify: discovery document, SSO round-trip, write unlock, one Apps
      create (public + basic), recycle revive.
- [ ] Create operator accounts; assign role groups; register passkeys.
- [ ] Enable `online_backup` in `server.toml` and test a restore once.

## 5. Ongoing

- [ ] Pin `kanidm/server` image digests in production compose files.
- [ ] Review `idm_*` membership quarterly (Groups → Export JSON + Reports
      diff).
- [ ] Keep CHANGELOG current; bump `package.json` per release.
- [ ] Rotate `idm_admin`; keep it out of chat/email.
