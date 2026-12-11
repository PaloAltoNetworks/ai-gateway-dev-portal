#!/usr/bin/env bash
# Verifies a release the way docs/install.html#verify tells a consumer to: with cosign and the release's own
# files, and no GitHub login. release.yml runs it on the files it is about to publish, and again on the
# published downloads.
#
#   verify-release.sh DIR IMAGE@sha256:DIGEST
#
# DIR holds the release's files, each next to its Sigstore bundle <file>.sigstore.json. Every file must carry
# build provenance from release.yml in this repository, for the ref and trigger below; SHA256SUMS must match;
# the hosted install file must pin IMAGE by that digest; and the image's own attestation must verify.
# CERT_REF and CERT_TRIGGER default to what a consumer pins (docs/install.html#verify).
set -euo pipefail
dir=$1 image=$2
repo=PaloAltoNetworks/ai-user-portal
ref=${CERT_REF:-refs/heads/main}
trigger=${CERT_TRIGGER:-push}
case "$image" in *@sha256:????????????????????????????????????????????????????????????????) ;; *) echo "::error::Name the image by digest, not '$image'"; exit 2 ;; esac

flags=(
  --type https://slsa.dev/provenance/v1
  --certificate-identity "https://github.com/$repo/.github/workflows/release.yml@$ref"
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
  --certificate-github-workflow-repository "$repo"
  --certificate-github-workflow-ref "$ref"
  --certificate-github-workflow-trigger "$trigger"
)

cd "$dir"
n=0
for f in ai-user-portal-* SHA256SUMS; do
  case "$f" in *.sigstore.json) continue ;; esac
  [ -f "$f.sigstore.json" ] || { echo "::error::$f has no Sigstore bundle ($f.sigstore.json)"; exit 1; }
  echo "== $f"
  cosign verify-blob-attestation "${flags[@]}" --bundle "$f.sigstore.json" "$f"
  n=$((n + 1))
done
[ "$n" -ge 9 ] || { echo "::error::Only $n files to verify; a release has 9"; exit 1; }

echo "== SHA256SUMS"
sha256sum -c SHA256SUMS

echo "== the install file pins $image"
want=${image#*@}
pinned=$(grep -oE 'image: [^ ]+' ai-user-portal-hosted.yaml | sed 's/^image: //' | sort -u)
for p in $pinned; do
  [ "${p##*@}" = "$want" ] || { echo "::error::ai-user-portal-hosted.yaml pins $p, not $want"; exit 1; }
done
[ -n "$pinned" ] || { echo "::error::ai-user-portal-hosted.yaml pins no image"; exit 1; }

echo "== $image"
cosign verify-attestation "${flags[@]}" "$image" > /dev/null
echo "Verified $n files, SHA256SUMS and the image, as $ref ($trigger)."
