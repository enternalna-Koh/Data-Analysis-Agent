#!/bin/sh
set -eu

dsh_home="${DSH_HOME:-/app/dsh-web}"
image_profile="${DSH_IMAGE_PROFILE_DIR:-/opt/dsh-image/profiles/web}"
cordis_template="${DSH_CORDIS_TEMPLATE:-/app/deploy/codespaces/cordis.patch.yml}"
env_file="${DSH_ENV_FILE:-/run/dsh-secrets/services/dsh-web.env}"

if [ ! -r "$env_file" ]; then
  echo "DSH web environment file is missing or unreadable: $env_file" >&2
  exit 1
fi

set -a
# shellcheck disable=SC1090
. "$env_file"
set +a

dsh_port="${DSH_PORT:-3081}"
if [ -z "${DSH_PUBLIC_ORIGIN:-}" ]; then
  DSH_PUBLIC_ORIGIN="http://127.0.0.1:${dsh_port}"
fi
export DSH_PUBLIC_ORIGIN

profile_dir="${dsh_home}/profiles/web"
mkdir -p "$profile_dir"

image_stamp_file="${image_profile}/.image-build-id"
target_stamp_file="${profile_dir}/.image-build-id"
image_stamp=""
target_stamp=""

if [ -f "$image_stamp_file" ]; then
  image_stamp="$(cat "$image_stamp_file")"
fi
if [ -f "$target_stamp_file" ]; then
  target_stamp="$(cat "$target_stamp_file")"
fi

if [ -z "$image_stamp" ] || [ "$image_stamp" != "$target_stamp" ] || [ ! -d "${profile_dir}/node_modules" ] || [ ! -d "${profile_dir}/local-plugins" ]; then
  rm -f "$target_stamp_file"
  for manifest in package.json pnpm-lock.yaml pnpm-workspace.yaml; do
    if [ -f "${image_profile}/${manifest}" ]; then
      cp -f "${image_profile}/${manifest}" "${profile_dir}/${manifest}"
    fi
  done

  rm -rf "${profile_dir}/local-plugins.next"
  cp -a "${image_profile}/local-plugins" "${profile_dir}/local-plugins.next"
  rm -rf "${profile_dir}/local-plugins"
  mv "${profile_dir}/local-plugins.next" "${profile_dir}/local-plugins"

  rm -rf "${profile_dir}/node_modules.next"
  cp -a "${image_profile}/node_modules" "${profile_dir}/node_modules.next"
  rm -rf "${profile_dir}/node_modules"
  mv "${profile_dir}/node_modules.next" "${profile_dir}/node_modules"

  printf '%s\n' "$image_stamp" > "$target_stamp_file"
fi

if [ ! -f "${profile_dir}/cordis.patch.yml" ]; then
  cp "$cordis_template" "${profile_dir}/cordis.patch.yml"
elif ! grep -Eq '^[[:space:]]*-[[:space:]]+id:[[:space:]]*["'"'"']?ui-brand-official["'"'"']?([[:space:]]|$)' "${profile_dir}/cordis.patch.yml"; then
  patch_tmp="${profile_dir}/cordis.patch.yml.brand-upgrade.$$"
  {
    printf '%s\n' '- id: ui-brand-official' '  disabled: true' ''
    cat "${profile_dir}/cordis.patch.yml"
  } > "$patch_tmp"
  mv "$patch_tmp" "${profile_dir}/cordis.patch.yml"
fi

if [ ! -f "${profile_dir}/cordis.yml" ]; then
  printf '[]\n' > "${profile_dir}/cordis.yml"
fi

if [ ! -f "${dsh_home}/skin-center-active.json" ]; then
  printf '{\n  "active": null,\n  "initialized": true\n}\n' > "${dsh_home}/skin-center-active.json"
fi

if [ "$#" -gt 0 ]; then
  exec "$@"
fi

set -- "${profile_dir}/node_modules/@deepseek-ai/dsh/lib/bin.js" --profile web --host 127.0.0.1 --port 3081 --no-open

if [ -n "${DSH_TRUSTED_HOSTS:-}" ]; then
  old_ifs="$IFS"
  IFS=','
  set -f
  for host in $DSH_TRUSTED_HOSTS; do
    trimmed="$(printf '%s' "$host" | tr -d '[:space:]')"
    if [ -n "$trimmed" ]; then
      set -- "$@" --trusted-host "$trimmed"
    fi
  done
  set +f
  IFS="$old_ifs"
fi

exec node /app/deploy/docker/runtime/dsh-web-ingress.mjs "$@"
