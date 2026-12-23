#!/usr/bin/env bash
# Packs each package whose version isn't on npm yet into ./packed.
set -euo pipefail
root=$PWD
mkdir -p packed
count=0
for folder in packages/*/; do
	name=$(jq -r .name "$folder/package.json")
	version=$(jq -r .version "$folder/package.json")
	status=$(curl --silent --show-error --retry 3 --output /dev/null --write-out '%{http_code}' \
		"https://registry.npmjs.org/${name/\//%2f}/$version")
	case $status in
		200) echo "$name $version is already published." ;;
		404)
			# npm repairs mistakes in package.json without failing, and that once
			# nearly removed the failstage command.
			# This job isn't logged in, and a dry run doesn't need to be.
			if (cd "$folder" && npm publish --dry-run --access public 2>&1) |
				grep "npm warn publish" | grep -v "requires you to be logged in"; then
				echo "::error::npm would change $name. Run npm pkg fix in $folder."
				exit 1
			fi
			(cd "$folder" && npm pack --silent --pack-destination "$root/packed")
			count=$((count + 1))
			;;
		*)
			echo "::error::npm answered $status for $name $version."
			exit 1
			;;
	esac
done
echo "count=$count" >>"${GITHUB_OUTPUT:-/dev/stdout}"
