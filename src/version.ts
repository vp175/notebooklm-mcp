import { readFileSync } from "fs";

/** This package's version, from the package.json beside `dist/`. */
export const VERSION: string = (
  JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf-8")) as {
    version: string;
  }
).version;
