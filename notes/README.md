# Notes

This folder holds workflow changes that a person applies.

- `ranges-workflow.patch` adds the daily workflow `ranges.yml`. It starts the command `ranges` with the App token, with the permission to read contents only. It keeps the answers of GitHub and npm for the next run in a sealed file.

Apply a patch from the root of the repository, and delete it in the same commit:

```sh
git apply notes/ranges-workflow.patch
```
