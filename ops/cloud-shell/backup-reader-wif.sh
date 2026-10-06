#!/usr/bin/env bash
# Read-only Firestore identity for the cloud church backup (spec P2-B step A-1).
#
# Run in Google Cloud Shell, signed in as the owner of the church Firebase
# projects:
#   bash ops/cloud-shell/backup-reader-wif.sh
#
# It creates (or confirms, if they already exist):
#   - service account church-backup-reader@lv-zion-duties.iam.gserviceaccount.com
#     with roles/datastore.viewer (read only) on lv-zion-duties, lv-wm-prayer,
#     lvz-rooms and lvz-tours-2026. No key is ever created.
#   - Workload Identity pool "github" in lv-zion-duties (shared: other lanes
#     add their own providers to the same pool) and provider
#     "church-data-backup" that only accepts GitHub Actions tokens from
#     lovelaceaml-hub/church-data-backup on refs/heads/main.
#   - the binding that lets only that repository's main branch act as the
#     service account.
# Safe to run again: every step checks first and converges. Prints no secrets
# (there are none: the identity is keyless).
set -euo pipefail

POOL_PROJECT="lv-zion-duties"
FIRESTORE_PROJECTS=(lv-zion-duties lv-wm-prayer lvz-rooms lvz-tours-2026)
SA_NAME="church-backup-reader"
SA_EMAIL="${SA_NAME}@${POOL_PROJECT}.iam.gserviceaccount.com"
POOL_ID="github"
PROVIDER_ID="church-data-backup"
REPO="lovelaceaml-hub/church-data-backup"
REF="refs/heads/main"
ISSUER="https://token.actions.githubusercontent.com"
CONDITION="assertion.repository == '${REPO}' && assertion.ref == '${REF}'"
MAPPING="google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.ref=assertion.ref,attribute.repository_owner=assertion.repository_owner"

say() { printf '\n==> %s\n' "$*"; }

say "Signed in as: $(gcloud config get-value account 2>/dev/null)"
PROJECT_NUMBER="$(gcloud projects describe "${POOL_PROJECT}" --format='value(projectNumber)')"
echo "    ${POOL_PROJECT} project number: ${PROJECT_NUMBER}"

say "Enabling the APIs keyless sign-in needs in ${POOL_PROJECT} (no-op if already on)"
gcloud services enable iam.googleapis.com iamcredentials.googleapis.com sts.googleapis.com \
  --project "${POOL_PROJECT}" --quiet

say "Service account ${SA_EMAIL}"
if gcloud iam service-accounts describe "${SA_EMAIL}" --project "${POOL_PROJECT}" >/dev/null 2>&1; then
  echo "    already exists"
else
  gcloud iam service-accounts create "${SA_NAME}" --project "${POOL_PROJECT}" \
    --display-name "Church backup reader (GitHub Actions, read only)" \
    --description "Reads the church Firestore databases for the nightly cloud backup. Keyless (Workload Identity Federation)." \
    --quiet
  echo "    created"
fi

for project in "${FIRESTORE_PROJECTS[@]}"; do
  say "Read-only Firestore access on ${project} (roles/datastore.viewer)"
  gcloud projects add-iam-policy-binding "${project}" \
    --member "serviceAccount:${SA_EMAIL}" --role roles/datastore.viewer \
    --condition None --quiet --format none
  echo "    bound"
done

say "Workload Identity pool '${POOL_ID}' in ${POOL_PROJECT}"
POOL_STATE="$(gcloud iam workload-identity-pools describe "${POOL_ID}" --project "${POOL_PROJECT}" --location global --format='value(state)' 2>/dev/null || true)"
if [ "${POOL_STATE}" = "ACTIVE" ]; then
  echo "    already exists"
elif [ "${POOL_STATE}" = "DELETED" ]; then
  gcloud iam workload-identity-pools undelete "${POOL_ID}" --project "${POOL_PROJECT}" --location global --quiet
  echo "    restored from deleted state"
else
  gcloud iam workload-identity-pools create "${POOL_ID}" --project "${POOL_PROJECT}" --location global \
    --display-name "GitHub Actions" --description "Keyless sign-in for Anthony's GitHub Actions workflows" --quiet
  echo "    created"
fi

say "Provider '${PROVIDER_ID}' (only ${REPO} on ${REF})"
PROVIDER_STATE="$(gcloud iam workload-identity-pools providers describe "${PROVIDER_ID}" --project "${POOL_PROJECT}" --location global --workload-identity-pool "${POOL_ID}" --format='value(state)' 2>/dev/null || true)"
if [ "${PROVIDER_STATE}" = "DELETED" ]; then
  gcloud iam workload-identity-pools providers undelete "${PROVIDER_ID}" --project "${POOL_PROJECT}" --location global --workload-identity-pool "${POOL_ID}" --quiet
  PROVIDER_STATE="ACTIVE"
fi
if [ "${PROVIDER_STATE}" = "ACTIVE" ]; then
  gcloud iam workload-identity-pools providers update-oidc "${PROVIDER_ID}" --project "${POOL_PROJECT}" --location global \
    --workload-identity-pool "${POOL_ID}" --issuer-uri "${ISSUER}" \
    --attribute-mapping "${MAPPING}" --attribute-condition "${CONDITION}" --quiet --format none
  echo "    already exists; mapping and condition re-applied"
else
  gcloud iam workload-identity-pools providers create-oidc "${PROVIDER_ID}" --project "${POOL_PROJECT}" --location global \
    --workload-identity-pool "${POOL_ID}" --display-name "church-data-backup (main)" --issuer-uri "${ISSUER}" \
    --attribute-mapping "${MAPPING}" --attribute-condition "${CONDITION}" --quiet
  echo "    created"
fi

say "Let only ${REPO} act as ${SA_EMAIL}"
PRINCIPAL="principalSet://iam.googleapis.com/projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/${POOL_ID}/attribute.repository/${REPO}"
gcloud iam service-accounts add-iam-policy-binding "${SA_EMAIL}" --project "${POOL_PROJECT}" \
  --role roles/iam.workloadIdentityUser --member "${PRINCIPAL}" --quiet --format none
echo "    bound"

PROVIDER_NAME="projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/${POOL_ID}/providers/${PROVIDER_ID}"

say "Check"
for project in "${FIRESTORE_PROJECTS[@]}"; do
  roles="$(gcloud projects get-iam-policy "${project}" --flatten='bindings[].members' \
    --filter="bindings.members:serviceAccount:${SA_EMAIL}" --format='value(bindings.role)' | tr '\n' ' ')"
  echo "    ${project}: ${roles:-NONE}"
done

cat <<DONE

Done. These two values are not secrets. Set them as repository variables
(from a Mac terminal signed in to GitHub, or paste them in GitHub, Settings,
Secrets and variables, Actions, Variables):

  gh variable set GCP_WIF_PROVIDER -R ${REPO} --body "${PROVIDER_NAME}"
  gh variable set GCP_BACKUP_SA    -R ${REPO} --body "${SA_EMAIL}"

GCP_WIF_PROVIDER = ${PROVIDER_NAME}
GCP_BACKUP_SA    = ${SA_EMAIL}
DONE
