import { exitWithResult, main } from "./cli.ts";

exitWithResult(main(process.argv.slice(2)));
