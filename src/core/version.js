import { readFileSync } from "node:fs";

/** @type {{ version: string }} */
const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));

export const VERSION = pkg.version;
