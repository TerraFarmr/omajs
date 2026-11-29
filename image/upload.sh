#!/bin/bash
# Upload the Omarchy image to R2 for the Worker (worker/index.ts).
#
# `wrangler r2 object put` takes at most 315 MB, so the image goes up as
# parts of PART_MIB MiB (distros/NAME/000, 001, ...), four at a time, and
# then a manifest (distros/NAME.json: size, part size, part count, ETag).
# The manifest goes last, so the Worker never sees one whose parts are not
# all there yet.
#
#   image/upload.sh [IMAGE] [NAME]    # default: build/distros/omarchy.ext4 as omarchy.ext4
#   BUCKET=omajs PART_MIB=256 JOBS=4 image/upload.sh
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(dirname "$here")
file=${1:-$root/build/distros/omarchy.ext4}
name=${2:-$(basename "$file")}
bucket=${BUCKET:-omajs}
part_mib=${PART_MIB:-256}
jobs=${JOBS:-4}
wrangler=("$root/node_modules/.bin/wrangler")

[[ -f $file ]] || { echo "no image at $file: run image/build.sh first" >&2; exit 1; }
size=$(stat -f %z "$file" 2>/dev/null || stat -c %s "$file")
part=$((part_mib * 1048576))
parts=$(( (size + part - 1) / part ))
echo "== $name: $((size / 1048576)) MiB in $parts parts of $part_mib MiB, to R2 bucket $bucket"
sum=$( (shasum -a 256 "$file" 2>/dev/null || sha256sum "$file") | cut -c1-16)
etag="\"$size-$sum\""

work="$root/build/upload-parts"
rm -rf "$work"
mkdir -p "$work"
trap 'rm -rf "$work"' EXIT
split -b "${part_mib}m" -a 3 -d "$file" "$work/part."

export bucket name work
printf '%s\n' "$work"/part.* | xargs -P "$jobs" -I{} bash -c '
	i=${1##*.}
	"$0" r2 object put "$bucket/distros/$name/$i" --file "$1" --remote --content-type application/octet-stream >/dev/null
	echo "   part $i uploaded"
' "${wrangler[0]}" {}

printf '{"size":%d,"partSize":%d,"parts":%d,"etag":%s}\n' "$size" "$part" "$parts" "$(printf '%s' "$etag" | sed 's/"/\\"/g; s/^/"/; s/$/"/')" > "$work/manifest.json"
"${wrangler[@]}" r2 object put "$bucket/distros/$name.json" --file "$work/manifest.json" --remote --content-type application/json >/dev/null
echo "== done: distros/$name.json $(cat "$work/manifest.json")"
