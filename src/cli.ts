import { readFileSync } from "node:fs";
import { run } from "./cli-main.js";

function pkgVersion(): string {
  try {
    const url = new URL("../package.json", import.meta.url);
    return (JSON.parse(readFileSync(url, "utf8")) as { version: string }).version;
  } catch {
    return "0.0.0";
  }
}

const handle = await run(process.argv.slice(2), process.env, pkgVersion());
if (handle.code !== undefined) {
  process.exit(handle.code);
}
const stop = () => {
  handle.shutdown?.().then(
    () => process.exit(0),
    () => process.exit(1),
  );
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
