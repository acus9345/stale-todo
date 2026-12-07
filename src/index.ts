// Entry point the Actions runner executes (dist/index.js).
import { run } from "./main.js";

run(process.env).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    const msg = (error instanceof Error ? error.message : String(error)).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
    console.log(`::error::${msg}`);
    process.exitCode = 1;
  },
);
