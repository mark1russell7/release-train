# Notes

This folder holds changes that a person applies later.

- `ranges-workflow.patch` adds the daily workflow `ranges.yml`. It starts the command `ranges` with the App token, with the permission to read contents only. It keeps the answers of GitHub and npm for the next run in a sealed file.
- `glob-match-to-files.patch` moves the patterns of package names and merge gates to `@mark1russell7/files/glob`. It waits for the release of files with the glob option `slash`.

Apply a patch from the root of the repository, and delete it in the same commit:

```sh
git apply notes/ranges-workflow.patch
```
